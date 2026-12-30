//! Does each document of the index say what PostgreSQL says now (PFI-332)? The count comparison of [`super::drift`]
//! does not see a missing document that a left-over one makes up for, nor old content under the right id. This
//! compares id by id, with the documents built by the same function the index is written with. An operator runs it
//! (`admin-cli search-verify`); `repair` writes only what differs, by the ordinary versioned write.

use std::collections::{HashMap, HashSet};

use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;

use super::docs::{self, Built};
use super::index::{Indexer, map_os};
use super::mapping::{KINDS, version_of};
use crate::error::CoreError;

/// Ids read, built and compared at a time.
const PAGE: usize = 1000;
/// Documents written by one request of a repair.
const REPAIR_PAGE: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Difference {
    /// PostgreSQL has it and the index does not.
    Missing,
    /// The index has it and must not: erased, trashed or never there.
    LeftOver,
    /// Both have it with other content.
    Old,
}

impl Difference {
    pub fn word(self) -> &'static str {
        match self {
            Difference::Missing => "missing",
            Difference::LeftOver => "left-over",
            Difference::Old => "old",
        }
    }
}

#[derive(Debug, Clone)]
pub struct KindReport {
    pub kind: &'static str,
    /// Ids compared, from either side.
    pub checked: usize,
    /// What still differed when looked at a second time, by id.
    pub found: Vec<(Uuid, Difference)>,
    /// With `repair`: what differs after it was written.
    pub remaining: Vec<(Uuid, Difference)>,
}

/// Changes not yet delivered to the index. While there are any, a difference may only be a delay.
pub async fn pending(indexer: &Indexer) -> Result<i64, CoreError> {
    Ok(super::drift::position(&indexer.pool).await?.0)
}

/// Compares one kind, and with `repair` writes the objects that differ.
pub async fn verify(indexer: &Indexer, kind: &str, repair: bool) -> Result<KindReport, CoreError> {
    verify_between(indexer, kind, repair, || async {}).await
}

/// [`verify`], running `between` after a repair has read a page from PostgreSQL and before it writes it, so that a
/// test can put a change there.
pub async fn verify_between<F: Future<Output = ()>>(
    indexer: &Indexer,
    kind: &str,
    repair: bool,
    mut between: impl FnMut() -> F,
) -> Result<KindReport, CoreError> {
    let kind = *KINDS
        .iter()
        .find(|known| **known == kind)
        .ok_or_else(|| CoreError::validation("unknown search kind"))?;
    // Nothing is read for a repair, let alone written, under a prefix another database uses.
    indexer.check_prefix().await?;
    let state = indexer.state(kind).await?;
    // While a kind is being built again the live index may still hold the old shape of its documents.
    let Some(live) = state
        .live_index
        .filter(|_| state.building_index.is_none() && state.mapping_version == version_of(kind))
    else {
        return Err(CoreError::conflict(
            "search_index_not_ready",
            "the index of this kind is not built yet or is being rebuilt; run again when search-status shows READY",
        ));
    };
    refresh(indexer, &live).await?;

    let mut suspects: Vec<Uuid> = Vec::new();
    let mut in_database: HashSet<Uuid> = HashSet::new();
    let mut after = None;
    loop {
        let mut conn = indexer.pool.acquire().await?;
        let ids = docs::scan(&mut conn, kind, after, PAGE as i64).await?;
        drop(conn);
        let Some(last) = ids.last().copied() else {
            break;
        };
        after = Some(last);
        suspects.extend(compare(indexer, kind, &live, &ids).await?.into_keys());
        in_database.extend(ids);
    }
    // What only the index knows.
    let mut checked = in_database.len();
    let mut last: Option<Value> = None;
    loop {
        let (ids, next) = indexed_ids(indexer, &live, last.as_ref()).await?;
        let others: Vec<Uuid> = ids
            .into_iter()
            .filter(|id| !in_database.contains(id))
            .collect();
        checked += others.len();
        suspects.extend(compare(indexer, kind, &live, &others).await?.into_keys());
        match next {
            Some(next) => last = Some(next),
            None => break,
        }
    }

    // A change delivered while the pages were read looks like a difference: each one is looked at once more.
    let found = look_again(indexer, kind, &live, &suspects).await?;
    let mut remaining = Vec::new();
    if repair && !found.is_empty() {
        let ids: Vec<Uuid> = found.iter().map(|(id, _)| *id).collect();
        for chunk in ids.chunks(REPAIR_PAGE) {
            // The write carries the version of this read: a change indexed after it is not overwritten.
            let built = build(indexer, kind, chunk).await?;
            between().await;
            indexer.write(kind, built).await?;
        }
        remaining = look_again(indexer, kind, &live, &ids).await?;
    }
    Ok(KindReport {
        kind,
        checked,
        found,
        remaining,
    })
}

async fn build(indexer: &Indexer, kind: &str, ids: &[Uuid]) -> Result<Vec<Built>, CoreError> {
    let mut conn = indexer.pool.acquire().await?;
    docs::build(&mut conn, kind, ids, &indexer.limits).await
}

async fn refresh(indexer: &Indexer, index: &str) -> Result<(), CoreError> {
    let (status, _) = indexer
        .client
        .admin(Method::POST, &format!("/{index}/_refresh"), None)
        .await
        .map_err(map_os)?;
    if status != 200 {
        return Err(CoreError::Internal(format!("search_refresh_{status}")));
    }
    Ok(())
}

async fn look_again(
    indexer: &Indexer,
    kind: &str,
    index: &str,
    ids: &[Uuid],
) -> Result<Vec<(Uuid, Difference)>, CoreError> {
    let mut found = Vec::new();
    if !ids.is_empty() {
        refresh(indexer, index).await?;
    }
    for chunk in ids.chunks(PAGE) {
        found.extend(compare(indexer, kind, index, chunk).await?);
    }
    found.sort_by_key(|(id, difference)| (*difference, *id));
    Ok(found)
}

/// The ids of `ids` whose document is not what PostgreSQL gives now.
async fn compare(
    indexer: &Indexer,
    kind: &str,
    index: &str,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Difference>, CoreError> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let built = build(indexer, kind, ids).await?;
    let (status, body) = indexer
        .client
        .admin(
            Method::POST,
            &format!("/{index}/_mget"),
            Some(&json!({"ids": ids})),
        )
        .await
        .map_err(map_os)?;
    let Some(answers) = body["docs"].as_array().filter(|_| status == 200) else {
        return Err(CoreError::Internal(format!("search_mget_{status}")));
    };
    let mut indexed: HashMap<Uuid, &Value> = HashMap::new();
    for answer in answers {
        // An object the index could not be asked about is not the same as one it does not hold.
        if answer.get("error").is_some() {
            return Err(CoreError::Internal("search_mget_item".into()));
        }
        if answer["found"] == true
            && let Some(id) = answer["_id"].as_str().and_then(|id| id.parse().ok())
        {
            indexed.insert(id, &answer["_source"]);
        }
    }
    for item in built {
        let difference = match (item.doc, indexed.get(&item.id)) {
            (Some(_), None) => Difference::Missing,
            (None, Some(_)) => Difference::LeftOver,
            (Some(doc), Some(held)) if comparable(&doc) != comparable(held) => Difference::Old,
            _ => continue,
        };
        out.insert(item.id, difference);
    }
    Ok(out)
}

/// What of a document must agree. PostgreSQL has no time for a Team, so its document holds the time it was built at: another
/// one each time, and nothing that could be repaired.
fn comparable(document: &Value) -> Value {
    let mut document = unordered(document);
    if document["spaceKind"] == "TEAM"
        && let Some(fields) = document.as_object_mut()
    {
        fields.remove("createdAt");
        fields.remove("updatedAt");
    }
    document
}

/// The value with every list in one order: the lists of a document are sets (who is mentioned, which labels), and
/// PostgreSQL may give them in another order each time.
fn unordered(value: &Value) -> Value {
    match value {
        Value::Array(items) => {
            let mut items: Vec<Value> = items.iter().map(unordered).collect();
            items.sort_by_cached_key(Value::to_string);
            Value::Array(items)
        }
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, value)| (key.clone(), unordered(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// One page of the ids the index holds, and where the next one starts.
async fn indexed_ids(
    indexer: &Indexer,
    index: &str,
    after: Option<&Value>,
) -> Result<(Vec<Uuid>, Option<Value>), CoreError> {
    let mut query = json!({"size": PAGE, "_source": false, "sort": [{"id": "asc"}]});
    if let Some(after) = after {
        query["search_after"] = after.clone();
    }
    let (status, body) = indexer
        .client
        .admin(Method::POST, &format!("/{index}/_search"), Some(&query))
        .await
        .map_err(map_os)?;
    let Some(hits) = body["hits"]["hits"].as_array().filter(|_| status == 200) else {
        return Err(CoreError::Internal(format!("search_scan_{status}")));
    };
    if body["_shards"]["failed"].as_u64() != Some(0) {
        return Err(CoreError::Internal("search_scan_partial".into()));
    }
    let ids = hits
        .iter()
        .filter_map(|hit| hit["_id"].as_str()?.parse().ok())
        .collect();
    let next = (hits.len() == PAGE)
        .then(|| hits.last().map(|hit| hit["sort"].clone()))
        .flatten();
    Ok((ids, next))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_time_a_team_was_indexed_at_is_no_difference() {
        let space = |kind: &str, at: &str, name: &str| json!({"spaceKind": kind, "createdAt": at, "updatedAt": at, "name": name});
        let same = |one: &Value, other: &Value| comparable(one) == comparable(other);
        assert!(same(
            &space("TEAM", "2026-12-01", "Design"),
            &space("TEAM", "2026-12-30", "Design")
        ));
        assert!(!same(
            &space("TEAM", "2026-12-01", "Design"),
            &space("TEAM", "2026-12-01", "Research")
        ));
        assert!(!same(
            &space("PROJECT", "2026-12-01", "Design"),
            &space("PROJECT", "2026-12-30", "Design")
        ));
    }

    #[test]
    fn lists_are_compared_as_sets_and_the_rest_exactly() {
        let one = json!({"a": ["x", "y"], "t": "text"});
        assert_eq!(
            unordered(&one),
            unordered(&json!({"t": "text", "a": ["y", "x"]}))
        );
        assert_ne!(
            unordered(&one),
            unordered(&json!({"t": "text", "a": ["y"]}))
        );
        assert_ne!(
            unordered(&one),
            unordered(&json!({"t": "Text", "a": ["x", "y"]}))
        );
    }
}
