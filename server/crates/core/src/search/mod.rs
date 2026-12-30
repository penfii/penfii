//! Workspace search on OpenSearch.
//!
//! OpenSearch finds candidates. Every candidate is then checked against PostgreSQL by the shared
//! visibility service, and every displayed field is read from PostgreSQL, so a stale or wrong index
//! can lose a result but never show one the person may not see.

mod results;
use results::{FileLink, display, visible_candidates};
mod request;
use request::{
    Asked, SearchPlan, kind_query, narrow_by_project_and_team, plan_search, readable, resolve,
};
pub mod client;
pub mod docs;
pub mod drift;
pub mod identifier;
pub mod index;
pub mod korean;
pub mod mapping;
pub mod query;
mod upkeep;
pub mod verify;

use std::collections::HashMap;
use std::sync::Arc;

use reqwest::Method;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use client::{OsClient, OsError};
use index::Indexer;
use query::Invalid;

const MARK_OPEN: char = '\u{E000}';
const MARK_CLOSE: char = '\u{E001}';
const MAX_ROUNDS: usize = 5;
const MAX_CANDIDATES: usize = 500;

#[derive(Clone)]
pub struct SearchEngine {
    pub indexer: Arc<Indexer>,
}

impl SearchEngine {
    pub fn new(pool: PgPool, client: OsClient) -> Self {
        Self {
            indexer: Arc::new(Indexer::new(pool, client)),
        }
    }

    /// Same engine with the operator's limits for Docs.
    pub fn with_limits(pool: PgPool, client: OsClient, limits: docs::BuildLimits) -> Self {
        Self {
            indexer: Arc::new(Indexer::new(pool, client).with_limits(limits)),
        }
    }
}

/// Why a search did not produce results.
#[derive(Debug)]
pub enum SearchError {
    Invalid(Invalid),
    Ambiguous {
        token: String,
        candidates: Vec<(Uuid, String)>,
    },
    Unavailable,
    Core(CoreError),
}

impl From<CoreError> for SearchError {
    fn from(error: CoreError) -> Self {
        SearchError::Core(error)
    }
}

impl From<sqlx::Error> for SearchError {
    fn from(error: sqlx::Error) -> Self {
        SearchError::Core(error.into())
    }
}

impl From<OsError> for SearchError {
    fn from(_: OsError) -> Self {
        SearchError::Unavailable
    }
}

impl From<Invalid> for SearchError {
    fn from(value: Invalid) -> Self {
        SearchError::Invalid(value)
    }
}

#[derive(Debug, Clone, Default)]
pub struct SearchParams {
    pub q: String,
    /// all | message | ticket | file | space | view | doc
    pub kind: String,
    pub state_ids: Vec<Uuid>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    pub tz: Option<String>,
    /// Also find what is in archived Projects and channels (and those places themselves). Off by default: archived
    /// places are kept readable, and a search does not look in them unless asked. Never widens what the person may read.
    pub include_archived: bool,
}

#[derive(Debug, Serialize)]
pub struct Segment {
    pub text: String,
    pub hit: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub kind: String,
    pub id: Uuid,
    pub title: String,
    pub subtitle: Option<String>,
    pub snippet: Vec<Segment>,
    pub created_at: Option<String>,
    /// The hit is in an archived place (an archived Project or channel, or what is inside one): readable, read-only.
    /// Only a search that asked for archived places (`includeArchived`) can return one; files carry no mark.
    #[serde(default)]
    pub archived: bool,
    pub fields: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub ready: bool,
    pub unavailable_kinds: Vec<String>,
    pub stale: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub query: String,
    pub normalized: Value,
    pub results: Vec<SearchResult>,
    pub next_cursor: Option<String>,
    pub status: IndexStatus,
}

// ---------------------------------------------------------------------------------------------
// Resolving the names a person typed into ids they are allowed to mean
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Building the OpenSearch query
// ---------------------------------------------------------------------------------------------

fn hash_of(value: &Value) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(&Sha256::digest(value.to_string().as_bytes())[..8])
}

fn encode_cursor(hash: &str, sort: &Value) -> String {
    hex::encode(json!({"h": hash, "s": sort}).to_string())
}

fn decode_cursor(cursor: &str, hash: &str) -> Result<Value, SearchError> {
    let bad = || {
        Invalid::new(
            "invalid_cursor",
            "cursor",
            "this cursor does not belong to this query",
        )
    };
    let bytes = hex::decode(cursor).map_err(|_| bad())?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    if value["h"].as_str() != Some(hash) {
        return Err(bad().into());
    }
    Ok(value["s"].clone())
}

struct Candidate {
    kind: String,
    id: Uuid,
    space_kind: Option<String>,
    source_version: i64,
    sort: Value,
    highlight: Option<String>,
}

fn candidates_from(response: &Value) -> Vec<Candidate> {
    response["hits"]["hits"]
        .as_array()
        .map(|hits| {
            hits.iter()
                .filter_map(|hit| {
                    let source = &hit["_source"];
                    let id = Uuid::parse_str(source["id"].as_str()?).ok()?;
                    // A comment can be edited or deleted without the index knowing yet (a comment is
                    // no new version of its Ticket or Doc), so its text is never taken from the index:
                    // a hit through a comment shows the excerpt PostgreSQL gives instead.
                    let highlight = hit["highlight"]
                        .as_object()
                        .and_then(|h| h.iter().find(|(field, _)| !field.starts_with("comments")))
                        .map(|(_, fragments)| fragments)
                        .and_then(|v| v.get(0))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    Some(Candidate {
                        kind: source["kind"].as_str()?.to_owned(),
                        id,
                        space_kind: source["spaceKind"].as_str().map(str::to_owned),
                        source_version: source["sourceVersion"].as_i64().unwrap_or(0),
                        sort: hit["sort"].clone(),
                        highlight,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Whether some shard did not answer: the hits are then only part of what matches, and must not pass for all of it.
fn has_holes(answer: &Value) -> bool {
    answer["_shards"]["failed"]
        .as_u64()
        .is_some_and(|failed| failed > 0)
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

pub async fn search(
    pool: &PgPool,
    engine: Option<&SearchEngine>,
    actor: Uuid,
    workspace_id: Uuid,
    params: SearchParams,
) -> Result<SearchResponse, SearchError> {
    // Everything in the request that can be refused before the database is touched.
    let SearchPlan {
        parsed,
        requested,
        limit,
        normalized,
        hash,
        after,
    } = plan_search(&params)?;

    let mut conn = pool.acquire().await?;
    access::require_member(&mut conn, workspace_id, actor).await?;
    let tz = params.tz.clone().unwrap_or_else(|| "UTC".into());
    let mut resolved = resolve(&mut conn, workspace_id, actor, &parsed, &tz).await?;
    narrow_by_project_and_team(&mut conn, &requested, &mut resolved).await?;
    // A Ticket number typed with a space, without a hyphen or short (PFI-187), only where it is a Ticket the person may see.
    let identified = if requested.contains(&"ticket") {
        identifier::identify(
            &mut conn,
            workspace_id,
            actor,
            &parsed.keywords,
            &parsed.adjacent,
            params.include_archived,
        )
        .await?
    } else {
        Vec::new()
    };
    let readable = readable(
        &mut conn,
        workspace_id,
        actor,
        &requested,
        params.include_archived,
    )
    .await?;
    drop(conn);

    // The directory kinds (people) are served elsewhere; this function is the index path.
    let Some(engine) = engine else {
        return Err(SearchError::Unavailable);
    };
    let states = engine.indexer.states().await?;
    let mut unavailable = Vec::new();
    let mut aliases = Vec::new();
    let mut should = Vec::new();
    for kind in &requested {
        let ready = states
            .iter()
            .any(|s| s.kind == *kind && s.live_index.is_some());
        if !ready {
            unavailable.push((*kind).to_owned());
            continue;
        }
        aliases.push(engine.indexer.client.alias(kind));
        if let Some(q) = kind_query(
            kind,
            workspace_id,
            actor,
            &parsed,
            &resolved,
            &Asked {
                state_ids: &params.state_ids,
                include_archived: params.include_archived,
                identified: &identified,
                readable: &readable,
            },
        ) {
            should.push(q);
        }
    }
    let status_of = |unavailable: Vec<String>, stale: bool| IndexStatus {
        ready: unavailable.is_empty(),
        unavailable_kinds: unavailable,
        stale,
    };
    if should.is_empty() {
        if !unavailable.is_empty() && requested.len() == unavailable.len() && !requested.is_empty()
        {
            // Everything asked for is still being indexed.
        }
        return Ok(SearchResponse {
            query: params.q,
            normalized,
            results: Vec::new(),
            next_cursor: None,
            status: status_of(unavailable, false),
        });
    }
    // Nothing typed at all: no results (never "everything").
    if parsed.is_empty() && params.state_ids.is_empty() {
        return Ok(SearchResponse {
            query: params.q,
            normalized,
            results: Vec::new(),
            next_cursor: None,
            status: status_of(unavailable, false),
        });
    }

    let has_text = !parsed.keywords.is_empty() || !parsed.phrases.is_empty();
    let sort = if has_text {
        json!([{"_score": "desc"}, {"createdAt": "desc"}, {"id": "asc"}])
    } else {
        json!([{"createdAt": "desc"}, {"id": "asc"}])
    };
    // Messages and Tickets are narrowed to what the person can read before they are candidates, so a search of only
    // those needs few spare ones. The other kinds are checked afterwards only.
    let narrowed = requested.iter().all(|k| matches!(*k, "message" | "ticket"));
    let size = if narrowed {
        (limit * 3).clamp(8, 100)
    } else {
        (limit * 3 + 5).min(100)
    };
    let mut cursor_sort = after;
    let mut collected: Vec<(Candidate, Option<String>, Option<FileLink>)> = Vec::new();
    let mut examined = 0usize;
    let mut exhausted = false;
    let mut stopped_at: Option<Value> = None;

    for _ in 0..MAX_ROUNDS {
        let mut body = json!({
            "size": size,
            "query": {"bool": {"should": should, "minimum_should_match": 1}},
            "sort": sort,
            "_source": ["id", "kind", "spaceKind", "sourceVersion"],
            "highlight": {
                "pre_tags": [MARK_OPEN.to_string()], "post_tags": [MARK_CLOSE.to_string()],
                "fragment_size": 140, "number_of_fragments": 1,
                "fields": {"text": {}, "title": {}, "description": {}, "comments": {}, "name": {}, "filename": {}, "body": {}, "databaseName": {}},
                "require_field_match": true
            }
        });
        if let Some(s) = &cursor_sort {
            body["search_after"] = s.clone();
        }
        let path = format!("/{}/_search?ignore_unavailable=true", aliases.join(","));
        let (status, response) = engine.indexer.client.search_request(&path, &body).await?;
        if status >= 400 || has_holes(&response) {
            return Err(SearchError::Unavailable);
        }
        let batch = candidates_from(&response);
        if batch.is_empty() {
            exhausted = true;
            break;
        }
        let full = batch.len() >= size;
        let last_sort = batch.last().map(|c| c.sort.clone());
        examined += batch.len();
        let mut conn = pool.acquire().await?;
        let found: Vec<&Candidate> = batch.iter().collect();
        let visible = visible_candidates(&mut conn, actor, &found, params.include_archived).await?;
        drop(conn);
        let mut stop = false;
        for candidate in batch {
            if !visible
                .ids
                .contains(&(candidate.kind.clone(), candidate.id))
            {
                continue;
            }
            let sort_here = candidate.sort.clone();
            let highlight = candidate.highlight.clone();
            let file_link = (candidate.kind == "file")
                .then(|| visible.file_links.get(&candidate.id).copied())
                .flatten();
            collected.push((candidate, highlight, file_link));
            if collected.len() == limit {
                stopped_at = Some(sort_here);
                stop = true;
                break;
            }
        }
        if stop {
            break;
        }
        cursor_sort = last_sort;
        if !full {
            exhausted = true;
            break;
        }
        if examined >= MAX_CANDIDATES {
            break;
        }
    }
    tracing::debug!(examined, returned = collected.len(), "search candidates");
    let next_cursor = if let Some(sort) = stopped_at {
        Some(encode_cursor(&hash, &sort))
    } else if !exhausted {
        cursor_sort.map(|sort| encode_cursor(&hash, &sort))
    } else {
        None
    };
    // A Ticket found by a Key it had before it moved says which one matched (PFI-187).
    let matched: HashMap<Uuid, String> = identified
        .iter()
        .map(|number| (number.ticket_id, number.key.clone()))
        .collect();
    let results = display(
        pool,
        actor,
        workspace_id,
        collected,
        &matched,
        params.include_archived,
    )
    .await?;
    let stale = {
        let oldest: Option<i64> = sqlx::query_scalar(&format!(
            "SELECT extract(epoch FROM now() - min(COALESCE(held_since, updated_at)))::bigint FROM penfii.consumer_receipts
             WHERE consumer='search' AND {}",
            crate::events::UNFINISHED
        ))
        .fetch_one(pool)
        .await?;
        oldest.is_some_and(|age| age > 60)
    };
    Ok(SearchResponse {
        query: params.q,
        normalized,
        results,
        next_cursor,
        status: status_of(unavailable, stale),
    })
}

/// Used by the admin CLI and tests: waits for the index to show the latest writes.
pub async fn refresh_all(engine: &SearchEngine) -> Result<(), CoreError> {
    let states = engine.indexer.states().await?;
    for state in states {
        for index in state.live_index.iter().chain(state.building_index.iter()) {
            engine
                .indexer
                .client
                .admin(Method::POST, &format!("/{index}/_refresh"), None)
                .await
                .map_err(index::map_os)?;
        }
    }
    Ok(())
}

pub fn consumer(engine: &SearchEngine) -> Arc<index::SearchConsumer> {
    Arc::new(index::SearchConsumer::new(engine.indexer.clone()))
}

/// Keeps indices created and built while the process runs. A failure is logged by code and tried
/// again; it never stops the process or any command.
pub fn spawn_maintenance(engine: SearchEngine) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("search maintenance", async move {
        while !crate::lifecycle::stopping() {
            let wait = match crate::lifecycle::guarded(
                "search maintenance",
                engine.indexer.backfill_all(),
            )
            .await
            {
                Ok(done) if done.is_empty() => 30,
                Ok(_) => 1,
                Err(error) => {
                    tracing::warn!(?error, "search index maintenance failed");
                    15
                }
            };
            crate::lifecycle::pause(std::time::Duration::from_secs(wait)).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_with_a_failed_shard_has_holes() {
        let answer =
            json!({"_shards": {"total": 6, "successful": 4, "failed": 2}, "hits": {"hits": []}});
        assert!(has_holes(&answer));
        assert!(!has_holes(
            &json!({"_shards": {"total": 6, "successful": 6, "failed": 0}})
        ));
        assert!(!has_holes(&json!({"hits": {"hits": []}})));
    }
}
