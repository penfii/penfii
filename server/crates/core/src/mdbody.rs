//! The write contract of a Markdown body (PFI-097, `CONTRACT.md` section 5): what every area that stores one runs
//! before it writes. The text is stored exactly as sent; the only change is the neutral label and the lower-case id
//! of well-formed internal links (`mdderive::normalise_references`).

use serde_json::{Map, json};

use crate::error::CoreError;
use crate::mdderive::{self, Derived, InvalidReason};

/// A body that passed the write contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked {
    /// What is stored.
    pub text: String,
    /// What the stored text names (computed from `text`, never from what was sent).
    pub derived: Derived,
}

#[derive(Debug, Clone, Copy)]
pub struct Rules {
    /// Limit in UTF-8 bytes of the text.
    pub max_bytes: usize,
    /// A blank body is refused unless the object has files (messages) or may be empty (descriptions, pages).
    pub allow_blank: bool,
}

pub fn check(text: &str, rules: Rules) -> Result<Checked, CoreError> {
    if text.contains('\0') {
        return Err(CoreError::rule(
            "body_invalid_character",
            "the text contains a NUL character",
        ));
    }
    if text.len() > rules.max_bytes {
        let mut extra = Map::new();
        extra.insert("limitBytes".into(), json!(rules.max_bytes));
        return Err(CoreError::rule_extra(
            "body_too_large",
            "the text exceeds the maximum size",
            extra,
        ));
    }
    if !rules.allow_blank && text.trim().is_empty() {
        return Err(CoreError::rule("body_empty", "the text is empty"));
    }
    let first = mdderive::derive(text);
    if let Some(bad) = first.invalid.first() {
        let mut extra = Map::new();
        extra.insert("index".into(), json!(bad.index));
        extra.insert(
            "reason".into(),
            json!(match bad.reason {
                InvalidReason::Malformed => "malformed",
                InvalidReason::ImageNotFile => "image_not_file",
            }),
        );
        return Err(CoreError::rule_extra(
            "reference_invalid",
            "an internal link is not well formed",
            extra,
        ));
    }
    if !first.restricted.is_empty() {
        // Placeholders are only meaningful for a viewer's text of an existing object and are restored before
        // this check (`restricted` module); one that reaches here was never issued.
        return Err(CoreError::rule(
            "restricted_token_invalid",
            "a restricted reference was not issued for this text",
        ));
    }
    let normal = mdderive::normalise_references(text);
    let derived = if normal == text {
        first
    } else {
        mdderive::derive(&normal)
    };
    Ok(Checked {
        text: normal,
        derived,
    })
}

/// A short Markdown field (a goal, a description, a reason): trimmed, empty means none, at most `limit` characters
/// (markup counts), then the write contract above (NUL, size, well-formed internal links). `too_long` is the message of the
/// 422 for the character limit. What is stored is what `check` returns.
pub fn short_field(
    text: Option<&str>,
    limit: usize,
    too_long: &str,
) -> Result<Option<String>, CoreError> {
    let Some(text) = text.map(str::trim).filter(|text| !text.is_empty()) else {
        return Ok(None);
    };
    if text.chars().count() > limit {
        return Err(CoreError::validation(too_long));
    }
    let rules = Rules {
        max_bytes: limit.saturating_mul(4),
        allow_blank: true,
    };
    Ok(Some(check(text, rules)?.text))
}

pub(crate) fn file_unusable(index: u32) -> CoreError {
    CoreError::rule_extra(
        "file_unusable",
        "the text names a file that cannot be used here",
        Map::from_iter([("index".into(), index.into())]),
    )
}

pub(crate) fn require_attached(
    links: &[(u32, uuid::Uuid)],
    attached: &[uuid::Uuid],
) -> Result<(), CoreError> {
    if let Some((index, _)) = links.iter().find(|(_, id)| !attached.contains(id)) {
        return Err(file_unusable(*index));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const U: &str = "11111111-1111-4111-8111-111111111111";
    const RULES: Rules = Rules {
        max_bytes: 8,
        allow_blank: false,
    };

    fn code(error: CoreError) -> &'static str {
        match error {
            CoreError::Rule { code, .. } => code,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn size_counts_utf8_bytes() {
        assert_eq!(code(check("한한한", RULES).unwrap_err()), "body_too_large");
        assert_eq!(check("한한ab", RULES).unwrap().text, "한한ab");
    }

    #[test]
    fn blank_nul_and_exactness() {
        assert_eq!(code(check(" \n\t", RULES).unwrap_err()), "body_empty");
        let lax = Rules {
            max_bytes: 100,
            allow_blank: true,
        };
        assert_eq!(check("  \n", lax).unwrap().text, "  \n");
        assert_eq!(
            code(check("a\0b", lax).unwrap_err()),
            "body_invalid_character"
        );
        assert_eq!(check("  x  \r\n\r\n", lax).unwrap().text, "  x  \r\n\r\n");
    }

    #[test]
    fn invalid_internal_links_are_refused_and_labels_made_neutral() {
        let lax = Rules {
            max_bytes: 1000,
            allow_blank: true,
        };
        assert_eq!(
            code(check("[x](penfii:user/nope)", lax).unwrap_err()),
            "reference_invalid"
        );
        assert_eq!(
            code(check(&format!("![x](penfii:user/{U})"), lax).unwrap_err()),
            "reference_invalid"
        );
        assert_eq!(
            code(check("[x](penfii:restricted/abc)", lax).unwrap_err()),
            "restricted_token_invalid"
        );
        let checked = check(&format!("hi [Mina Kim](penfii:user/{U})"), lax).unwrap();
        assert_eq!(checked.text, format!("hi [@](penfii:user/{U})"));
        assert_eq!(checked.derived.mentions.len(), 1);
        // Inside code nothing is a reference.
        assert!(check("`[x](penfii:user/nope)`", lax).is_ok());
    }

    /// The cases of the shared write fixtures that are about the text alone (CONTRACT section 12): the ones for any
    /// surface and the size limits, run with the case's own limit. The other cases are run by the integration tests.
    #[test]
    fn shared_write_fixtures_of_the_text() {
        let file: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../contracts/markdown-fixtures/write.json"
        )))
        .unwrap();
        let mut ran = Vec::new();
        for case in file["cases"].as_array().unwrap() {
            let request = &case["request"];
            if case["surface"] != "any" && request.get("limitBytes").is_none() {
                continue;
            }
            let rules = Rules {
                max_bytes: request["limitBytes"]
                    .as_u64()
                    .map_or(1 << 20, |n| n as usize),
                allow_blank: false,
            };
            let text = request["body"].as_str().unwrap();
            let expect = &case["expect"];
            match expect["code"].as_str() {
                Some(expected) => {
                    assert_eq!(expect["status"], 422, "{case}");
                    assert_eq!(code(check(text, rules).unwrap_err()), expected, "{case}");
                }
                None => assert_eq!(check(text, rules).unwrap().text, text, "{case}"),
            }
            ran.push(case["id"].as_str().unwrap().to_owned());
        }
        assert_eq!(
            ran,
            [
                "nul-char",
                "limit-counts-utf8-bytes",
                "limit-exact",
                "penfii-autolink"
            ],
        );
    }
}
