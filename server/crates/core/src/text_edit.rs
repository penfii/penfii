//! The edit engine of `doc_text_edit` (CONTRACT.md 6.3): ordered edits applied to a text, atomically.
//!
//! Pure: it knows a text, a list of edits and nothing else (no database, no permissions, no revision store). The caller
//! gives it the text the person sees (the *viewer text*, in which a hidden reference is a placeholder
//! `[restricted](penfii:restricted/<token>)`), hands the result to the save path of CONTRACT 4.4, and answers with the
//! `changed` ranges.
//!
//! Rules:
//! * edits run **in order**, each on the running text left by the previous one, so a later `find` sees an earlier edit;
//! * `find` is a literal (no pattern) and must match **exactly once** (non-overlapping, left to right) unless
//!   `occurrence` (1-based) names which one: no match is [`EditError::NoMatch`], several are [`EditError::Ambiguous`]
//!   with their number (never the matched text);
//! * `replace_range` offsets are UTF-8 **byte** offsets into the running text and must lie on character boundaries;
//! * an edit that cuts a placeholder partially, or inserts inside one, is [`EditError::TouchesRestricted`]; replacing or
//!   deleting a whole placeholder, and inserting next to one, are fine (CONTRACT 4.4: the editor may edit the page);
//! * the call is atomic: the first failing edit returns its error and nothing else, the text is only returned whole;
//! * the result lists the ranges the edits wrote, in the **new** text, sorted, merged where they touch; a pure deletion
//!   is an empty range at its place.

use serde_json::Value;

/// Most edits one call may hold (CONTRACT 6.3).
pub const MAX_EDITS: usize = 50;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Edit {
    Replace {
        find: String,
        with: String,
        occurrence: Option<usize>,
    },
    InsertAfter {
        find: String,
        text: String,
        occurrence: Option<usize>,
    },
    InsertBefore {
        find: String,
        text: String,
        occurrence: Option<usize>,
    },
    ReplaceRange {
        start: usize,
        end: usize,
        with: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Range {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Applied {
    pub text: String,
    pub changed: Vec<Range>,
}

/// Why an edit call failed. `index` is the 0-based position of the edit in the request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EditError {
    /// The request is not shaped right (unknown op, missing or mistyped field, empty `find`, no edits).
    Invalid {
        index: Option<usize>,
        reason: &'static str,
    },
    TooManyEdits {
        max: usize,
    },
    NoMatch {
        index: usize,
    },
    Ambiguous {
        index: usize,
        matches: usize,
    },
    /// `occurrence` is larger than the number of matches.
    OccurrenceOutOfRange {
        index: usize,
        matches: usize,
    },
    /// A range outside the text, reversed, or inside a character.
    BadRange {
        index: usize,
    },
    TouchesRestricted {
        index: usize,
    },
    /// The result is longer than the limit the caller set.
    TooLarge {
        max_bytes: usize,
    },
    /// The revision the caller edited from is not the current one.
    VersionConflict {
        current: i64,
    },
}

impl EditError {
    /// The stable error code of the MCP tool.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid { .. } => "invalid_arguments",
            Self::TooManyEdits { .. } => "too_many_edits",
            Self::NoMatch { .. } => "edit_no_match",
            Self::Ambiguous { .. } => "edit_ambiguous",
            Self::OccurrenceOutOfRange { .. } => "edit_no_match",
            Self::BadRange { .. } => "edit_bad_range",
            Self::TouchesRestricted { .. } => "edit_touches_restricted",
            Self::TooLarge { .. } => "body_too_large",
            Self::VersionConflict { .. } => "version_conflict",
        }
    }

    /// The index of the edit at fault, where there is one.
    pub fn index(&self) -> Option<usize> {
        match self {
            Self::Invalid { index, .. } => *index,
            Self::NoMatch { index }
            | Self::Ambiguous { index, .. }
            | Self::OccurrenceOutOfRange { index, .. }
            | Self::BadRange { index }
            | Self::TouchesRestricted { index } => Some(*index),
            _ => None,
        }
    }
}

impl std::fmt::Display for EditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid {
                index: Some(i),
                reason,
            } => write!(f, "edit {i}: {reason}"),
            Self::Invalid {
                index: None,
                reason,
            } => f.write_str(reason),
            Self::TooManyEdits { max } => write!(f, "at most {max} edits"),
            Self::NoMatch { index } => write!(f, "edit {index}: the text to find is not there"),
            Self::Ambiguous { index, matches } => write!(
                f,
                "edit {index}: the text to find is there {matches} times; make it longer or give an occurrence"
            ),
            Self::OccurrenceOutOfRange { index, matches } => write!(
                f,
                "edit {index}: the text to find is there only {matches} times"
            ),
            Self::BadRange { index } => write!(
                f,
                "edit {index}: the range is outside the text or inside a character"
            ),
            Self::TouchesRestricted { index } => write!(
                f,
                "edit {index}: it would change a reference you may not see"
            ),
            Self::TooLarge { max_bytes } => {
                write!(f, "the result is longer than {max_bytes} bytes")
            }
            Self::VersionConflict { current } => {
                write!(f, "the page is at revision {current}, read it again")
            }
        }
    }
}

impl std::error::Error for EditError {}

impl Edit {
    /// Reads the `edits` argument of the tool: `[{op:"replace", find, with, occurrence?} | {op:"insert_after"|"insert_before",
    /// find, text, occurrence?} | {op:"replace_range", start, end, with}]`. Unknown members are refused, so a misspelt one
    /// is not silently ignored.
    pub fn parse_all(value: &Value) -> Result<Vec<Edit>, EditError> {
        let items = value.as_array().ok_or(EditError::Invalid {
            index: None,
            reason: "edits must be an array",
        })?;
        if items.is_empty() {
            return Err(EditError::Invalid {
                index: None,
                reason: "give at least one edit",
            });
        }
        if items.len() > MAX_EDITS {
            return Err(EditError::TooManyEdits { max: MAX_EDITS });
        }
        items
            .iter()
            .enumerate()
            .map(|(index, item)| Self::parse(item, index))
            .collect()
    }

    fn parse(item: &Value, index: usize) -> Result<Edit, EditError> {
        let bad = |reason| EditError::Invalid {
            index: Some(index),
            reason,
        };
        let object = item
            .as_object()
            .ok_or_else(|| bad("an edit is an object"))?;
        let op = object
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("an edit needs an op"))?;
        let allowed: &[&str] = match op {
            "replace" => &["op", "find", "with", "occurrence"],
            "insert_after" | "insert_before" => &["op", "find", "text", "occurrence"],
            "replace_range" => &["op", "start", "end", "with"],
            _ => {
                return Err(bad(
                    "op is replace, insert_after, insert_before or replace_range",
                ));
            }
        };
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err(bad("an edit has a member this op does not know"));
        }
        let string = |key: &str, reason| match object.get(key) {
            Some(Value::String(text)) => Ok(text.clone()),
            _ => Err(bad(reason)),
        };
        let find = || {
            let find = string("find", "find must be a string")?;
            if find.is_empty() {
                Err(bad("find must not be empty"))
            } else {
                Ok(find)
            }
        };
        let occurrence = || match object.get("occurrence") {
            None | Some(Value::Null) => Ok(None),
            Some(value) => match value.as_u64() {
                Some(n) if n >= 1 => Ok(Some(n as usize)),
                _ => Err(bad("occurrence is a whole number from 1")),
            },
        };
        let offset = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .ok_or_else(|| bad("start and end are whole numbers"))
        };
        Ok(match op {
            "replace" => Edit::Replace {
                find: find()?,
                with: string("with", "with must be a string")?,
                occurrence: occurrence()?,
            },
            "insert_after" => Edit::InsertAfter {
                find: find()?,
                text: string("text", "text must be a string")?,
                occurrence: occurrence()?,
            },
            "insert_before" => Edit::InsertBefore {
                find: find()?,
                text: string("text", "text must be a string")?,
                occurrence: occurrence()?,
            },
            _ => Edit::ReplaceRange {
                start: offset("start")?,
                end: offset("end")?,
                with: string("with", "with must be a string")?,
            },
        })
    }
}

/// Applies `edits` to `text`. `max_bytes` bounds the result (`None`: no bound).
pub fn apply(text: &str, edits: &[Edit], max_bytes: Option<usize>) -> Result<Applied, EditError> {
    if edits.is_empty() {
        return Err(EditError::Invalid {
            index: None,
            reason: "give at least one edit",
        });
    }
    if edits.len() > MAX_EDITS {
        return Err(EditError::TooManyEdits { max: MAX_EDITS });
    }
    let mut running = text.to_string();
    let mut changed: Vec<Range> = Vec::new();
    for (index, edit) in edits.iter().enumerate() {
        // The bytes the edit removes or sits in, and what it writes there.
        let (start, end, insert): (usize, usize, &str) = match edit {
            Edit::Replace {
                find,
                with,
                occurrence,
            } => {
                let at = locate(&running, find, *occurrence, index)?;
                (at, at + find.len(), with)
            }
            Edit::InsertAfter {
                find,
                text,
                occurrence,
            } => {
                let at = locate(&running, find, *occurrence, index)? + find.len();
                (at, at, text)
            }
            Edit::InsertBefore {
                find,
                text,
                occurrence,
            } => {
                let at = locate(&running, find, *occurrence, index)?;
                (at, at, text)
            }
            Edit::ReplaceRange { start, end, with } => {
                if start > end
                    || *end > running.len()
                    || !running.is_char_boundary(*start)
                    || !running.is_char_boundary(*end)
                {
                    return Err(EditError::BadRange { index });
                }
                (*start, *end, with)
            }
        };
        // A placeholder may be replaced, deleted or moved whole (the editor has edit rights on the page, CONTRACT 4.4);
        // cutting one partially, or inserting inside it, is refused. An insertion at its edge is fine.
        for span in placeholders(&running) {
            let cuts = if start == end {
                start > span.start && start < span.end
            } else {
                start < span.end && end > span.start && !(start <= span.start && end >= span.end)
            };
            if cuts {
                return Err(EditError::TouchesRestricted { index });
            }
        }
        running.replace_range(start..end, insert);
        note_change(&mut changed, start, end, insert.len());
        if let Some(max) = max_bytes
            && running.len() > max
        {
            return Err(EditError::TooLarge { max_bytes: max });
        }
    }
    Ok(Applied {
        text: running,
        changed: merged(changed),
    })
}

/// Like [`apply`], after checking that the revision the caller edited from is the current one.
pub fn apply_at_revision(
    text: &str,
    current: i64,
    expected: i64,
    edits: &[Edit],
    max_bytes: Option<usize>,
) -> Result<Applied, EditError> {
    if current != expected {
        return Err(EditError::VersionConflict { current });
    }
    apply(text, edits, max_bytes)
}

/// The byte offset of the match `find` names.
fn locate(
    text: &str,
    find: &str,
    occurrence: Option<usize>,
    index: usize,
) -> Result<usize, EditError> {
    let found: Vec<usize> = text.match_indices(find).map(|(at, _)| at).collect();
    match (occurrence, found.len()) {
        (_, 0) => Err(EditError::NoMatch { index }),
        (None, 1) => Ok(found[0]),
        (None, matches) => Err(EditError::Ambiguous { index, matches }),
        (Some(n), matches) if n > matches => {
            Err(EditError::OccurrenceOutOfRange { index, matches })
        }
        (Some(n), _) => Ok(found[n - 1]),
    }
}

/// `[restricted](penfii:restricted/<token>)` (and the image form `![…](…)`): the byte spans in `text`.
fn placeholders(text: &str) -> Vec<Range> {
    const OPEN: &str = "](penfii:restricted/";
    let mut spans = Vec::new();
    let mut from = 0;
    while let Some(found) = text[from..].find(OPEN) {
        let bracket_close = from + found;
        let after = bracket_close + OPEN.len();
        from = after;
        let Some(label_open) = text[..bracket_close]
            .rfind(['[', '\n'])
            .filter(|&at| text.as_bytes()[at] == b'[')
        else {
            continue;
        };
        let Some(token_len) = text[after..].find(')') else {
            continue;
        };
        let token = &text[after..after + token_len];
        if token.is_empty()
            || !token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == '~')
        {
            continue;
        }
        let start = if label_open > 0 && text.as_bytes()[label_open - 1] == b'!' {
            label_open - 1
        } else {
            label_open
        };
        spans.push(Range {
            start,
            end: after + token_len + 1,
        });
    }
    spans
}

/// Records that `[start, end)` of the running text became `len` bytes, moving the ranges written before.
fn note_change(changed: &mut Vec<Range>, start: usize, end: usize, len: usize) {
    let delta = len as isize - (end - start) as isize;
    let shift = |at: usize| (at as isize + delta) as usize;
    let mut merged = Range {
        start,
        end: start + len,
    };
    let mut kept = Vec::with_capacity(changed.len() + 1);
    for range in changed.drain(..) {
        if range.end <= start {
            kept.push(range); // wholly before
        } else if range.start >= end {
            kept.push(Range {
                start: shift(range.start),
                end: shift(range.end),
            }); // wholly after
        } else {
            // Touches the replaced bytes: one range covering both.
            merged.start = merged.start.min(range.start);
            merged.end = merged.end.max(if range.end >= end {
                shift(range.end)
            } else {
                start + len
            });
        }
    }
    kept.push(merged);
    *changed = kept;
}

/// Sorted, with ranges that touch or overlap made one (an empty range stays unless something covers it).
fn merged(mut ranges: Vec<Range>) -> Vec<Range> {
    ranges.sort_by_key(|r| (r.start, r.end));
    let mut out: Vec<Range> = Vec::new();
    for range in ranges {
        match out.last_mut() {
            Some(last) if range.start <= last.end => last.end = last.end.max(range.end),
            _ => out.push(range),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const FIXTURES: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../contracts/markdown-fixtures"
    );

    fn load(name: &str) -> Vec<Value> {
        let text = std::fs::read_to_string(format!("{FIXTURES}/{name}"))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        serde_json::from_str::<Value>(&text).unwrap()["cases"]
            .as_array()
            .unwrap()
            .clone()
    }

    /// `{id, request:{expectedRevision, edits, currentText, currentRevision?, maxBytes?}, expect}`:
    /// `expect` is an error (`code`, and `matches`/`index` when given) or the result (`text` or `storedBody`, `changed`).
    fn check(case: &Value) {
        let id = case["id"].as_str().unwrap();
        let request = &case["request"];
        let expected = request["expectedRevision"].as_i64().unwrap();
        let current = request
            .get("currentRevision")
            .and_then(Value::as_i64)
            .unwrap_or(expected);
        let max = request
            .get("maxBytes")
            .and_then(Value::as_u64)
            .map(|n| n as usize);
        let result = Edit::parse_all(&request["edits"]).and_then(|edits| {
            apply_at_revision(
                request["currentText"].as_str().unwrap(),
                current,
                expected,
                &edits,
                max,
            )
        });
        let expect = &case["expect"];
        if let Some(code) = expect.get("code").and_then(Value::as_str) {
            let error = result.expect_err(id);
            assert_eq!(error.code(), code, "{id}: {error}");
            if let Some(matches) = expect.get("matches").and_then(Value::as_u64) {
                assert!(
                    matches!(error, EditError::Ambiguous { matches: m, .. } if m as u64 == matches),
                    "{id}: {error:?}"
                );
            }
            if let Some(index) = expect.get("index").and_then(Value::as_u64) {
                assert_eq!(error.index(), Some(index as usize), "{id}");
            }
        } else {
            let applied = result.unwrap_or_else(|e| panic!("{id}: {e}"));
            let text = expect
                .get("text")
                .or_else(|| expect.get("storedBody"))
                .and_then(Value::as_str)
                .unwrap();
            assert_eq!(applied.text, text, "{id}");
            if let Some(changed) = expect.get("changed").and_then(Value::as_array) {
                let ranges: Vec<[usize; 2]> =
                    applied.changed.iter().map(|r| [r.start, r.end]).collect();
                let wanted: Vec<[usize; 2]> = changed
                    .iter()
                    .map(|r| {
                        [
                            r[0].as_u64().unwrap() as usize,
                            r[1].as_u64().unwrap() as usize,
                        ]
                    })
                    .collect();
                assert_eq!(ranges, wanted, "{id}: changed");
            }
        }
    }

    #[test]
    fn shared_write_cases() {
        let cases: Vec<Value> = load("write.json")
            .into_iter()
            .filter(|c| c["id"].as_str().unwrap().starts_with("doc-text-edit-"))
            .collect();
        assert_eq!(cases.len(), 4);
        cases.iter().for_each(check);
    }

    #[test]
    fn knowledge_cases() {
        let cases = load("text-edit-knowledge.json");
        assert!(cases.len() >= 25);
        cases.iter().for_each(check);
    }

    #[test]
    fn placeholders_need_a_label_bracket_a_token_and_a_close() {
        let spans = |text: &str| placeholders(text).len();
        assert_eq!(spans("a [restricted](penfii:restricted/tok_en-1) b"), 1);
        assert_eq!(spans("a ![restricted](penfii:restricted/tok) b"), 1);
        assert_eq!(spans("a [restricted](penfii:restricted/) b"), 0);
        assert_eq!(spans("a restricted](penfii:restricted/tok) b"), 0);
        assert_eq!(
            spans("a [x](penfii:ticket/22222222-2222-4222-8222-222222222222) b"),
            0
        );
        assert_eq!(
            spans("[restricted](penfii:restricted/a) [restricted](penfii:restricted/b)"),
            2
        );
    }

    #[test]
    fn an_insertion_at_the_edge_of_a_placeholder_is_allowed_inside_it_is_not() {
        let text = "x[restricted](penfii:restricted/t)y";
        let edges = [
            Edit::ReplaceRange {
                start: 1,
                end: 1,
                with: "-".into(),
            },
            Edit::InsertAfter {
                find: "(penfii:restricted/t)".into(),
                text: "+".into(),
                occurrence: None,
            },
        ];
        assert_eq!(
            apply(text, &edges, None).unwrap().text,
            "x-[restricted](penfii:restricted/t)+y"
        );
        let inside = [Edit::InsertBefore {
            find: "penfii".into(),
            text: "+".into(),
            occurrence: None,
        }];
        assert_eq!(
            apply(text, &inside, None),
            Err(EditError::TouchesRestricted { index: 0 })
        );
    }

    // --- property: a naive byte model ---------------------------------------------------------------------------

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    const PIECES: &[&str] = &["a", "b", "한", "글", "😀", "\n", " ", "x"];

    fn random(rng: &mut Rng, max: usize) -> String {
        (0..rng.below(max + 1))
            .map(|_| PIECES[rng.below(PIECES.len())])
            .collect()
    }

    /// Replaces by position on random char boundaries, against a model that tags every written byte: the result text is
    /// the model's, every written byte is in a changed range, and no byte that was not written is.
    #[test]
    fn range_edits_match_a_byte_model_and_report_exactly_what_was_written() {
        let mut rng = Rng(0xDEAD_BEEF_1234_5678);
        for _ in 0..3000 {
            let original = random(&mut rng, 12);
            let mut model: Vec<(u8, bool)> = original.bytes().map(|b| (b, false)).collect();
            let mut edits = Vec::new();
            for _ in 0..1 + rng.below(5) {
                let current = String::from_utf8(model.iter().map(|(b, _)| *b).collect()).unwrap();
                let bounds: Vec<usize> = current
                    .char_indices()
                    .map(|(i, _)| i)
                    .chain([current.len()])
                    .collect();
                let (a, b) = (
                    bounds[rng.below(bounds.len())],
                    bounds[rng.below(bounds.len())],
                );
                let (start, end) = (a.min(b), a.max(b));
                let with = random(&mut rng, 4);
                model.splice(start..end, with.bytes().map(|b| (b, true)));
                edits.push(Edit::ReplaceRange { start, end, with });
            }
            let applied = apply(&original, &edits, None).unwrap();
            let expected: String =
                String::from_utf8(model.iter().map(|(b, _)| *b).collect()).unwrap();
            assert_eq!(applied.text, expected);
            for pair in applied.changed.windows(2) {
                assert!(
                    pair[0].end < pair[1].start,
                    "ranges are sorted and apart: {:?}",
                    applied.changed
                );
            }
            for (at, (_, written)) in model.iter().enumerate() {
                let inside = applied.changed.iter().any(|r| at >= r.start && at < r.end);
                assert_eq!(
                    inside, *written,
                    "byte {at} of {expected:?} (from {original:?}, {edits:?}): {:?}",
                    applied.changed
                );
            }
        }
    }

    #[test]
    fn a_failing_edit_gives_no_text() {
        let edits = [
            Edit::Replace {
                find: "a".into(),
                with: "b".into(),
                occurrence: None,
            },
            Edit::Replace {
                find: "zz".into(),
                with: "c".into(),
                occurrence: None,
            },
        ];
        assert_eq!(
            apply("a", &edits, None),
            Err(EditError::NoMatch { index: 1 })
        );
    }

    #[test]
    fn parse_refuses_what_is_not_an_edit() {
        for bad in [
            json!("x"),
            json!({}),
            json!([1]),
            json!([{"op": "replace", "find": "a"}]),
            json!([{"op": "replace", "find": "a", "with": 1}]),
            json!([{"op": "replace", "find": "a", "with": "b", "occurrence": 0}]),
            json!([{"op": "replace_range", "start": -1, "end": 2, "with": ""}]),
            json!([{"op": "replace_range", "start": 1, "end": 2, "with": "", "find": "a"}]),
        ] {
            assert!(
                matches!(Edit::parse_all(&bad), Err(EditError::Invalid { .. })),
                "{bad}"
            );
        }
    }
}
