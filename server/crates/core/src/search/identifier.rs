//! Ticket numbers typed the way people type them (PFI-187): `FDS-045`, `fds 045`, `FDS045`, and `FDS-45` for a number that
//! is written with a leading zero.
//!
//! A key token or a prefix word followed by a number word (next to each other, outside quotes and filter values) is
//! one *site*. The words of a site are read as a Ticket number only when that reading is a Ticket of this Workspace that
//! the person may see, by its key or by a key it had before it moved. Only then are the words taken out of the text search,
//! and the Ticket ranks first among whatever else the other words and filters let through. When nothing resolves, or when
//! two readings find different Tickets, the words stay exactly as typed and go through the ordinary search: the answer
//! is the same whether a hidden Ticket has that number or not, so it cannot be found by asking.

use std::collections::{BTreeSet, HashMap, HashSet};

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::SearchError;
use crate::visibility::{self, ArchivedKind};
use crate::work::ticket_key::{PREFIX_MAX, PREFIX_MIN, format_key};

/// The width a Key's number has at least (`PFI-001`): a number typed with fewer digits may be one that was left short.
const KEY_WIDTH: usize = 3;
/// More digits than this are never a number of ours (the counter is a `bigint`, but nobody has that many Tickets).
const MAX_DIGITS: usize = 9;

/// One way of reading words as a Ticket number.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Reading {
    /// How many keywords the reading uses (1 for `FDS-045` or `FDS045`, 2 for `FDS 045`).
    words: usize,
    prefix: String,
    digits: String,
}

impl Reading {
    /// The Key as typed, and the Key with the number brought to its usual width when it was typed short.
    fn keys(&self) -> (String, Option<String>) {
        let typed = format!("{}-{}", self.prefix, self.digits);
        let padded = (self.digits.len() < KEY_WIDTH)
            .then(|| self.digits.parse::<i64>().ok())
            .flatten()
            .filter(|n| *n > 0)
            .map(|n| format_key(&self.prefix, n))
            .filter(|key| *key != typed);
        (typed, padded)
    }
}

/// A Ticket number found in the keywords, taken out of the text search for Tickets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identified {
    /// Index of the first keyword it replaces.
    pub first: usize,
    /// How many keywords it replaces.
    pub words: usize,
    /// The Key the person means, upper case. The Ticket may have had it before it moved.
    pub key: String,
    pub ticket_id: Uuid,
}

fn prefix_like(word: &str) -> bool {
    (PREFIX_MIN..=PREFIX_MAX).contains(&word.len())
        && word.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && word.chars().all(|c| c.is_ascii_alphanumeric())
}

fn number_like(word: &str) -> bool {
    !word.is_empty() && word.len() <= MAX_DIGITS && word.chars().all(|c| c.is_ascii_digit())
}

/// Every way the keyword at `at` (with the one after it, when it follows directly) can be read as a Key's prefix and number.
fn readings(keywords: &[String], adjacent: &[bool], at: usize) -> BTreeSet<Reading> {
    let mut out = BTreeSet::new();
    let word = keywords[at].as_str();
    if !word.is_ascii() {
        return out;
    }
    if let Some((prefix, digits)) = word.split_once('-') {
        // `FDS-045`.
        if prefix_like(prefix) && number_like(digits) {
            out.insert(Reading {
                words: 1,
                prefix: prefix.to_ascii_uppercase(),
                digits: digits.to_owned(),
            });
        }
    } else {
        // `FDS045`: a Prefix may hold digits (`AB1`), so every place where only digits follow is a reading.
        for cut in PREFIX_MIN..word.len() {
            let (prefix, digits) = word.split_at(cut);
            if prefix_like(prefix) && number_like(digits) {
                out.insert(Reading {
                    words: 1,
                    prefix: prefix.to_ascii_uppercase(),
                    digits: digits.to_owned(),
                });
            }
        }
        // `FDS 045`: two words that stand next to each other.
        if prefix_like(word)
            && adjacent.get(at + 1).copied().unwrap_or(false)
            && let Some(next) = keywords.get(at + 1)
            && number_like(next)
        {
            out.insert(Reading {
                words: 2,
                prefix: word.to_ascii_uppercase(),
                digits: next.clone(),
            });
        }
    }
    out
}

/// The Ticket numbers the keywords hold that resolve to one Ticket this person may see (`include_archived`: as the results
/// are, Tickets of archived places count only when they are asked for).
pub(super) async fn identify(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
    keywords: &[String],
    adjacent: &[bool],
    include_archived: bool,
) -> Result<Vec<Identified>, SearchError> {
    let sites: Vec<(usize, BTreeSet<Reading>)> = (0..keywords.len())
        .map(|at| (at, readings(keywords, adjacent, at)))
        .filter(|(_, found)| !found.is_empty())
        .collect();
    if sites.is_empty() {
        return Ok(Vec::new());
    }
    let mut wanted: BTreeSet<String> = BTreeSet::new();
    for (_, found) in &sites {
        for reading in found {
            let (typed, padded) = reading.keys();
            wanted.insert(typed);
            wanted.extend(padded);
        }
    }
    let wanted: Vec<String> = wanted.into_iter().collect();
    // A Ticket by its Key, or by a Key it had before it moved to another Project; both are upper case and indexed.
    let rows = sqlx::query(
        "SELECT t.public_key AS key, t.id FROM penfii.tickets t
          WHERE t.workspace_id = $1 AND t.public_key = ANY($2)
         UNION
         SELECT a.alias_key, a.ticket_id FROM penfii.ticket_key_aliases a
          WHERE a.workspace_id = $1 AND a.alias_key = ANY($2)",
    )
    .bind(workspace_id)
    .bind(&wanted)
    .fetch_all(&mut *conn)
    .await?;
    let mut found: HashMap<String, Vec<Uuid>> = HashMap::new();
    for row in rows {
        found
            .entry(row.try_get("key")?)
            .or_default()
            .push(row.try_get("id")?);
    }
    let candidates: Vec<Uuid> = found
        .values()
        .flatten()
        .copied()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut readable: HashSet<Uuid> = visibility::tickets(conn, actor, &candidates)
        .await
        .map_err(SearchError::from)?;
    if !include_archived && !readable.is_empty() {
        let ids: Vec<Uuid> = readable.iter().copied().collect();
        let archived = visibility::in_archived_places(conn, ArchivedKind::Ticket, &ids).await?;
        readable.retain(|id| !archived.contains(id));
    }
    let tickets_of = |key: &str| -> Vec<Uuid> {
        found
            .get(key)
            .map(|ids| {
                ids.iter()
                    .copied()
                    .filter(|id| readable.contains(id))
                    .collect()
            })
            .unwrap_or_default()
    };

    let mut out: Vec<Identified> = Vec::new();
    let mut skip_until = 0;
    for (at, readings) in sites {
        if at < skip_until {
            continue;
        }
        // The Key as typed wins; a short number is brought to its usual width only when nothing as typed is a Ticket.
        let mut literal: BTreeSet<(Uuid, String, usize)> = BTreeSet::new();
        let mut short: BTreeSet<(Uuid, String, usize)> = BTreeSet::new();
        for reading in &readings {
            let (typed, padded) = reading.keys();
            for id in tickets_of(&typed) {
                literal.insert((id, typed.clone(), reading.words));
            }
            if let Some(padded) = padded {
                for id in tickets_of(&padded) {
                    short.insert((id, padded.clone(), reading.words));
                }
            }
        }
        let chosen = if literal.is_empty() { short } else { literal };
        let one: BTreeSet<Uuid> = chosen.iter().map(|(id, _, _)| *id).collect();
        if one.len() != 1 {
            // Nothing, or two readings that name different Tickets: the words are text.
            continue;
        }
        // Several readings of the same Ticket (`AB1045` as `AB1-045`) use the same words; the widest reading takes them.
        let Some((ticket_id, key, words)) = chosen.into_iter().max_by_key(|(_, _, words)| *words)
        else {
            continue;
        };
        skip_until = at + words;
        out.push(Identified {
            first: at,
            words,
            key,
            ticket_id,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(list: &[&str]) -> (Vec<String>, Vec<bool>) {
        let keywords: Vec<String> = list.iter().map(|w| (*w).to_owned()).collect();
        let adjacent = vec![true; keywords.len()];
        (keywords, adjacent)
    }

    fn found(list: &[&str], at: usize) -> Vec<(usize, String, String)> {
        let (keywords, adjacent) = words(list);
        readings(&keywords, &adjacent, at)
            .into_iter()
            .map(|r| (r.words, r.prefix, r.digits))
            .collect()
    }

    #[test]
    fn a_hyphenated_key_a_joined_key_and_two_words_are_readings() {
        assert_eq!(found(&["fds-045"], 0), [(1, "FDS".into(), "045".into())]);
        // A Prefix may hold digits, so the number may start at any digit: only the Tickets that exist decide.
        assert_eq!(
            found(&["FDS045"], 0),
            [
                (1, "FDS".into(), "045".into()),
                (1, "FDS0".into(), "45".into()),
                (1, "FDS04".into(), "5".into())
            ]
        );
        assert_eq!(found(&["fds", "045"], 0), [(2, "FDS".into(), "045".into())]);
        assert!(found(&["fds", "045"], 1).is_empty());
    }

    #[test]
    fn a_prefix_with_digits_has_every_split_as_a_reading() {
        let all = found(&["AB1045"], 0);
        assert_eq!(
            all,
            [
                (1, "AB1".into(), "045".into()),
                (1, "AB10".into(), "45".into()),
                (1, "AB104".into(), "5".into()),
                (1, "AB".into(), "1045".into()),
            ]
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>()
        );
    }

    #[test]
    fn other_words_are_not_readings() {
        for word in [
            "배포",
            "release",
            "12",
            "-12",
            "a-1",
            "v1.2",
            "FDS-",
            "ABCDEFGHIJK-1",
            "FDS-12a",
        ] {
            assert!(found(&[word], 0).is_empty(), "{word}");
        }
        // Two words are a reading only when they stand next to each other in the query.
        let keywords = vec!["fds".to_owned(), "045".to_owned()];
        assert!(readings(&keywords, &[true, false], 0).is_empty());
    }

    #[test]
    fn a_short_number_is_also_read_at_the_usual_width() {
        let short = Reading {
            words: 1,
            prefix: "FDS".into(),
            digits: "45".into(),
        };
        assert_eq!(short.keys(), ("FDS-45".into(), Some("FDS-045".into())));
        let usual = Reading {
            words: 1,
            prefix: "FDS".into(),
            digits: "045".into(),
        };
        assert_eq!(usual.keys(), ("FDS-045".into(), None));
        let long = Reading {
            words: 1,
            prefix: "FDS".into(),
            digits: "1045".into(),
        };
        assert_eq!(long.keys(), ("FDS-1045".into(), None));
        let zero = Reading {
            words: 1,
            prefix: "FDS".into(),
            digits: "0".into(),
        };
        assert_eq!(zero.keys(), ("FDS-0".into(), None));
    }
}
