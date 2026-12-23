//! Index lifecycle: creation, live updates from events, and the full (re)build.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::Method;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::client::{Failure, OsClient, OsError};
use super::docs::{self, Built};
use super::mapping::{KINDS, index_body, version_of};
use crate::error::CoreError;
use crate::events::{BatchFuture, EventRow, ExternalConsumer, HandlerFuture, ReadyFuture};

pub fn map_os(error: OsError) -> CoreError {
    CoreError::Internal(error.code())
}

#[derive(Debug, Clone)]
pub struct KindState {
    pub kind: String,
    pub mapping_version: i32,
    pub live_index: Option<String>,
    pub building_index: Option<String>,
    pub phase: String,
    pub last_error_code: Option<String>,
}

#[derive(Clone)]
pub struct Indexer {
    pub pool: PgPool,
    pub client: OsClient,
    pub limits: docs::BuildLimits,
}

impl Indexer {
    pub fn new(pool: PgPool, client: OsClient) -> Self {
        Self {
            pool,
            client,
            limits: docs::BuildLimits::default(),
        }
    }

    /// The operator's limits for what one document may hold.
    pub fn with_limits(mut self, limits: docs::BuildLimits) -> Self {
        self.limits = limits;
        self
    }

    pub async fn states(&self) -> Result<Vec<KindState>, CoreError> {
        let mut out = Vec::new();
        for kind in KINDS {
            out.push(self.state(kind).await?);
        }
        Ok(out)
    }

    pub async fn state(&self, kind: &str) -> Result<KindState, CoreError> {
        sqlx::query(
            "INSERT INTO penfii.search_index_state(kind, mapping_version) VALUES($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(kind)
        .bind(version_of(kind))
        .execute(&self.pool)
        .await?;
        let row = sqlx::query(
            "SELECT kind, mapping_version, live_index, building_index, phase, last_error_code FROM penfii.search_index_state WHERE kind=$1",
        )
        .bind(kind)
        .fetch_one(&self.pool)
        .await?;
        Ok(KindState {
            kind: row.try_get("kind")?,
            mapping_version: row.try_get("mapping_version")?,
            live_index: row.try_get("live_index")?,
            building_index: row.try_get("building_index")?,
            phase: row.try_get("phase")?,
            last_error_code: row.try_get("last_error_code")?,
        })
    }

    /// Creates what is missing and marks kinds whose mapping is out of date. Safe to call often.
    pub async fn ensure(&self) -> Result<(), CoreError> {
        for kind in KINDS {
            let mut state = self.state(kind).await?;
            // OpenSearch is derived data and is not part of a backup: after a restore into a new
            // OpenSearch, or after its volume was lost, PostgreSQL can name a live index that the
            // alias no longer points at. It may be gone, or a write may have made OpenSearch create
            // an index of that name on the fly (with a guessed mapping and no alias). Either way it
            // does not answer searches: forget it, and the kind is built again below.
            if let Some(live) = state.live_index.clone()
                && !self.alias_points_at(kind, &live).await?
            {
                sqlx::query(
                    "UPDATE penfii.search_index_state SET live_index=NULL, phase='BUILDING', updated_at=now() WHERE kind=$1 AND live_index=$2",
                )
                .bind(kind)
                .bind(&live)
                .execute(&self.pool)
                .await?;
                tracing::warn!(kind, index = %live, "the live search index is missing in OpenSearch; rebuilding it from PostgreSQL");
                state = self.state(kind).await?;
            }
            let stale = state.live_index.is_some() && state.mapping_version != version_of(kind);
            let needs_build =
                state.building_index.is_none() && (state.live_index.is_none() || stale);
            if needs_build {
                self.start_build(kind, state.live_index.is_some()).await?;
            } else if let Some(building) = &state.building_index
                && !self.made_here(building).await?
            {
                // The index under construction was deleted underneath us (or made up by a write
                // after that). Its checkpoint describes documents that are gone, so the build starts
                // over under a new name instead of resuming into an empty index.
                tracing::warn!(kind, index = %building, "the search index under construction is missing; starting its build again");
                self.start_build(kind, state.live_index.is_some()).await?;
            }
        }
        Ok(())
    }

    /// Whether the alias of `kind` points at `index` (false when either is missing).
    async fn alias_points_at(&self, kind: &str, index: &str) -> Result<bool, CoreError> {
        let alias = self.client.alias(kind);
        let (status, _) = self
            .client
            .admin(Method::HEAD, &format!("/{index}/_alias/{alias}"), None)
            .await
            .map_err(map_os)?;
        match status {
            200 => Ok(true),
            404 => Ok(false),
            other => Err(CoreError::Internal(format!("search_alias_check_{other}"))),
        }
    }

    /// Whether `index` exists and was created by `create_index` for this database, not made up by
    /// OpenSearch for a write that named it.
    async fn made_here(&self, index: &str) -> Result<bool, CoreError> {
        let (status, body) = self
            .client
            .admin(
                Method::GET,
                &format!("/{index}/_mapping?filter_path=*.mappings._meta"),
                None,
            )
            .await
            .map_err(map_os)?;
        match status {
            200 => {
                let owner = self.owner_id().await?;
                Ok(body[index]["mappings"]["_meta"]["owner"].as_str() == Some(owner.as_str()))
            }
            404 => Ok(false),
            other => Err(CoreError::Internal(format!("search_index_check_{other}"))),
        }
    }

    /// Names this database to the indices it creates, so another database that uses the same
    /// prefix on the same OpenSearch can be told apart from it.
    pub async fn owner_id(&self) -> Result<String, CoreError> {
        sqlx::query(
            "INSERT INTO penfii.foundation_state(key)
             SELECT 'search_owner:' || gen_random_uuid()
             WHERE NOT EXISTS (SELECT 1 FROM penfii.foundation_state WHERE key LIKE 'search_owner:%')",
        )
        .execute(&self.pool)
        .await?;
        let key: String = sqlx::query_scalar(
            "SELECT min(key) FROM penfii.foundation_state WHERE key LIKE 'search_owner:%'",
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(key.trim_start_matches("search_owner:").to_owned())
    }

    /// Fails when an index under this prefix belongs to another database. Indices made before
    /// owners were recorded carry none and are accepted. Nothing is ever deleted here.
    pub async fn check_prefix(&self) -> Result<(), CoreError> {
        let ours = self.owner_id().await?;
        let (status, body) = self
            .client
            .admin(
                Method::GET,
                &format!(
                    "/{}-v*/_mapping?filter_path=*.mappings._meta",
                    self.client.config.prefix
                ),
                None,
            )
            .await
            .map_err(map_os)?;
        if status == 404 {
            return Ok(());
        }
        if !(200..300).contains(&status) {
            return Err(CoreError::Internal("search_prefix_check".into()));
        }
        let foreign = body.as_object().into_iter().flatten().any(|(_, index)| {
            index["mappings"]["_meta"]["owner"]
                .as_str()
                .is_some_and(|owner| owner != ours)
        });
        if foreign {
            return Err(CoreError::conflict(
                "search_prefix_in_use",
                "these OpenSearch indices were made by another database, or by this one before it was recreated; set PENFII_OPENSEARCH_INDEX_PREFIX to a name of its own, or delete the old indices",
            ));
        }
        Ok(())
    }

    async fn create_index(&self, kind: &str, name: &str) -> Result<(), CoreError> {
        let mut index = index_body(kind);
        index["mappings"]["_meta"] = json!({"owner": self.owner_id().await?});
        let (status, body) = self
            .client
            .admin(Method::PUT, &format!("/{name}"), Some(&index))
            .await
            .map_err(map_os)?;
        if !(200..300).contains(&status) {
            let kind_of_error = body["error"]["type"].as_str().unwrap_or("unknown");
            if kind_of_error != "resource_already_exists_exception" {
                return Err(CoreError::Internal(format!(
                    "search_index_create_{kind_of_error}"
                )));
            }
        }
        Ok(())
    }

    async fn start_build(&self, kind: &str, has_live: bool) -> Result<(), CoreError> {
        let name = format!(
            "{}-v{}-{}-{}",
            self.client.config.prefix,
            version_of(kind),
            kind,
            chrono::Utc::now().format("%Y%m%d%H%M%S%3f")
        );
        self.create_index(kind, &name).await?;
        sqlx::query(
            "UPDATE penfii.search_index_state SET building_index=$2, phase=$3, checkpoint='{}'::jsonb, last_error_code=NULL, updated_at=now() WHERE kind=$1",
        )
        .bind(kind)
        .bind(&name)
        .bind(if has_live { "STALE_MAPPING" } else { "BUILDING" })
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Starts a rebuild of a kind that is ready (used by `admin-cli search reindex`).
    pub async fn request_reindex(&self, kind: &str) -> Result<(), CoreError> {
        let state = self.state(kind).await?;
        if state.building_index.is_none() {
            self.start_build(kind, state.live_index.is_some()).await?;
        }
        Ok(())
    }

    /// The live index and the one being built, if any.
    async fn write_targets(&self, kind: &str) -> Result<Vec<String>, CoreError> {
        let state = self.state(kind).await?;
        let targets: Vec<String> = state
            .live_index
            .iter()
            .chain(state.building_index.iter())
            .cloned()
            .collect();
        if targets.is_empty() {
            return Err(CoreError::Internal("search_index_missing".into()));
        }
        Ok(targets)
    }

    /// Writes documents to the live index and to the index being built, if any.
    pub async fn write(&self, kind: &str, built: Vec<Built>) -> Result<(), CoreError> {
        if built.is_empty() {
            return Ok(());
        }
        let targets = self.write_targets(kind).await?;
        let lines: String = built
            .iter()
            .map(|item| bulk_lines(&targets, item))
            .collect();
        let response = self.client.bulk(lines).await.map_err(map_os)?;
        let failed = failed_items(&response);
        if !failed.is_empty() {
            return Err(CoreError::Internal(
                if failed.values().all(|f| *f == Failure::Service) {
                    "search_unavailable".into()
                } else {
                    format!("search_bulk_items_failed_{}", failed.len())
                },
            ));
        }
        Ok(())
    }

    /// Rebuilds the documents for a set of ids from PostgreSQL and writes them.
    pub async fn refresh(&self, kind: &str, ids: &[Uuid]) -> Result<(), CoreError> {
        let mut conn = self.pool.acquire().await?;
        let built = docs::build(&mut conn, kind, ids, &self.limits).await?;
        drop(conn);
        self.write(kind, built).await
    }

    /// What an event changes in the index: (kind, ids).
    async fn targets(&self, event: &EventRow) -> Result<Vec<(&'static str, Vec<Uuid>)>, CoreError> {
        Ok(match event.target_kind.as_str() {
            "TICKET" => {
                // Trash, restore, archive and purge change which of its files are searchable.
                let files: Vec<Uuid> = sqlx::query_scalar(
                    "SELECT file_id FROM penfii.ticket_attachments WHERE ticket_id=$1",
                )
                .bind(event.target_id)
                .fetch_all(&self.pool)
                .await?;
                let mut out = vec![("ticket", vec![event.target_id])];
                if !files.is_empty() {
                    out.push(("file", files));
                }
                out
            }
            "MESSAGE" => {
                let files: Vec<Uuid> = sqlx::query_scalar(
                    "SELECT file_id FROM penfii.message_attachments WHERE message_id=$1",
                )
                .bind(event.target_id)
                .fetch_all(&self.pool)
                .await?;
                let mut out = vec![("message", vec![event.target_id])];
                if !files.is_empty() {
                    out.push(("file", files));
                }
                out
            }
            "FILE" => vec![("file", vec![event.target_id])],
            "CHANNEL" | "PROJECT" | "TEAM" => vec![("space", vec![event.target_id])],
            "VIEW" => vec![("view", vec![event.target_id])],
            "DOC" => {
                // A save, a comment or a delete can change which of the page's files are in it now.
                // Files the body stopped naming keep their row for a while, so they are rebuilt (and
                // dropped) too; a deleted comment's files are retired, which their own event handles.
                let files: Vec<Uuid> = sqlx::query_scalar(
                    "SELECT file_id FROM penfii.doc_page_files WHERE page_id=$1
                     UNION SELECT cf.file_id FROM penfii.doc_comment_files cf
                           JOIN penfii.doc_comments c ON c.id = cf.comment_id WHERE c.page_id=$1",
                )
                .bind(event.target_id)
                .fetch_all(&self.pool)
                .await?;
                let mut out = vec![("doc", vec![event.target_id])];
                if !files.is_empty() {
                    out.push(("file", files));
                }
                out
            }
            _ => Vec::new(),
        })
    }

    pub async fn apply(&self, event: &EventRow) -> Result<(), CoreError> {
        for (kind, ids) in self.targets(event).await? {
            self.refresh(kind, &ids).await?;
        }
        Ok(())
    }

    /// [`Self::apply`] for a batch: each object is built once, from the state PostgreSQL has now, and each kind is
    /// written by bulk request. One result per event, in order: an event fails when one of its objects did, so a
    /// document that cannot be indexed does not take the others with it. When OpenSearch cannot be used at all, every
    /// event not yet written gets that error, no further request is made and the second value is its code.
    pub async fn apply_batch(
        &self,
        events: &[EventRow],
    ) -> (Vec<Result<(), CoreError>>, Option<String>) {
        let mut results: Vec<Result<(), CoreError>> = events.iter().map(|_| Ok(())).collect();
        // kind -> object -> the events that changed it
        let mut wanted: BTreeMap<&'static str, BTreeMap<Uuid, Vec<usize>>> = BTreeMap::new();
        for (index, event) in events.iter().enumerate() {
            match self.targets(event).await {
                Ok(targets) => {
                    for (kind, ids) in targets {
                        for id in ids {
                            wanted
                                .entry(kind)
                                .or_default()
                                .entry(id)
                                .or_default()
                                .push(index);
                        }
                    }
                }
                Err(error) => results[index] = Err(error),
            }
        }
        let mut unavailable: Option<String> = None;
        for (kind, objects) in wanted {
            let failed = match &unavailable {
                None => {
                    let ids: Vec<Uuid> = objects.keys().copied().collect();
                    match self.refresh_each(kind, &ids).await {
                        Ok(failed) => failed,
                        Err(code) => {
                            unavailable = Some(code);
                            HashMap::new()
                        }
                    }
                }
                Some(_) => HashMap::new(),
            };
            for (id, indices) in objects {
                let Some(code) = unavailable.as_ref().or_else(|| failed.get(&id)) else {
                    continue;
                };
                for index in indices {
                    // A document's own failure is not hidden behind one that says nothing about it.
                    let kept = matches!(&results[index], Err(CoreError::Internal(old)) if !SearchConsumer::service_code(old));
                    if !kept {
                        results[index] = Err(CoreError::Internal(code.clone()));
                    }
                }
            }
        }
        (results, unavailable)
    }

    /// Builds and writes the objects of one kind. `Ok`: the error code of each object that failed. `Err`: the error
    /// code of a failure that stops the batch (OpenSearch cannot be used at all, or the database).
    async fn refresh_each(
        &self,
        kind: &str,
        ids: &[Uuid],
    ) -> Result<HashMap<Uuid, String>, String> {
        let mut pass = Pass::default();
        let built = match self.build(kind, ids).await {
            Ok(built) => built,
            Err(CoreError::DbUnavailable(_)) => return Err("db_unavailable".into()),
            // One object may be what cannot be built: find it.
            Err(_) => {
                let mut built = Vec::new();
                for id in ids {
                    match self.build(kind, std::slice::from_ref(id)).await {
                        Ok(one) => built.extend(one),
                        Err(error) => {
                            tracing::warn!(kind, %id, ?error, "search document could not be built");
                            pass.failed.insert(*id, "search_build_failed".into());
                        }
                    }
                }
                built
            }
        };
        if built.is_empty() {
            return Ok(pass.failed);
        }
        let targets = match self.write_targets(kind).await {
            Ok(targets) => targets,
            Err(CoreError::DbUnavailable(_)) => return Err("db_unavailable".into()),
            // This kind has no index to write: the other kinds go on.
            Err(_) => {
                for item in &built {
                    pass.failed.insert(item.id, "search_index_missing".into());
                }
                return Ok(pass.failed);
            }
        };
        // Requests of a bounded size: a large one could time out or be refused as a whole, again and again.
        let mut chunk: Vec<(Uuid, String)> = Vec::new();
        let mut size = 0;
        let mut items = built.iter().peekable();
        while let Some(item) = items.next() {
            let lines = bulk_lines(&targets, item);
            size += lines.len();
            chunk.push((item.id, lines));
            if size < BULK_BYTES && items.peek().is_some() {
                continue;
            }
            self.send_chunk(&chunk, &mut pass).await?;
            chunk.clear();
            size = 0;
        }
        self.judge_suspects(kind, &targets, &mut pass).await;
        Ok(pass.failed)
    }

    async fn build(&self, kind: &str, ids: &[Uuid]) -> Result<Vec<Built>, CoreError> {
        let mut conn = self.pool.acquire().await?;
        docs::build(&mut conn, kind, ids, &self.limits).await
    }

    /// Whether OpenSearch answers at all. It says nothing about whether writes work.
    pub async fn answers(&self) -> bool {
        matches!(
            self.client
                .request(Method::GET, "/", None, self.client.config.search_timeout)
                .await,
            Ok((200, _))
        )
    }

    /// One bulk request. One refused as a whole for its content (400, 413) is sent again object by object. One that
    /// fails as a whole while OpenSearch answers is sent again in halves, to find what it fails for.
    async fn send_chunk(&self, chunk: &[(Uuid, String)], pass: &mut Pass) -> Result<(), String> {
        if pass.failures_in_a_row >= GIVE_UP_AFTER {
            for (id, _) in chunk {
                pass.failed.insert(*id, pass.last_code.clone());
            }
            return Ok(());
        }
        let lines: String = chunk.iter().map(|(_, lines)| lines.as_str()).collect();
        match self.client.bulk(lines).await {
            Ok(response) => {
                // An answer with errors that names no object leaves none of them known to be written.
                if response["errors"] == json!(true) && response["items"].as_array().is_none() {
                    return Err("search_bulk_answer_unreadable".into());
                }
                pass.failures_in_a_row = 0;
                let failures = failed_items(&response);
                if let Some((_, lines)) = chunk.iter().find(|(id, _)| !failures.contains_key(id)) {
                    pass.written = Some(lines.clone());
                }
                for (id, failure) in failures {
                    match failure {
                        Failure::Poison => {
                            pass.failed.insert(id, "search_bulk_item_failed".into());
                        }
                        Failure::Service => pass
                            .suspects
                            .push((id, "search_bulk_item_unavailable".into())),
                    }
                }
            }
            Err(error) if error.failure() == Failure::Service => {
                if !self.answers().await {
                    return Err(error.code());
                }
                pass.failures_in_a_row += 1;
                pass.last_code = error.code();
                if chunk.len() == 1 {
                    pass.suspects.push((chunk[0].0, error.code()));
                } else {
                    let (first, second) = chunk.split_at(chunk.len() / 2);
                    Box::pin(self.send_chunk(first, pass)).await?;
                    Box::pin(self.send_chunk(second, pass)).await?;
                }
            }
            Err(error) if chunk.len() == 1 => {
                pass.failed.insert(chunk[0].0, error.code());
            }
            Err(_) => {
                for one in chunk {
                    Box::pin(self.send_chunk(std::slice::from_ref(one), pass)).await?;
                }
            }
        }
        Ok(())
    }

    /// A failure that could be the service's is the document's own only with evidence: a write to the same index that
    /// succeeds after it. Then the document is charged an attempt; otherwise nothing is.
    async fn judge_suspects(&self, kind: &str, targets: &[String], pass: &mut Pass) {
        if pass.suspects.is_empty() {
            return;
        }
        let lines = match pass.written.take() {
            Some(lines) => Some(lines),
            None => self
                .another_document(kind, &pass.suspects)
                .await
                .map(|item| bulk_lines(targets, &item)),
        };
        let writes_work = match lines {
            Some(lines) => self.client.bulk(lines).await.is_ok_and(|response| {
                response["errors"] != json!(true)
                    || response["items"].is_array() && failed_items(&response).is_empty()
            }),
            None => false,
        };
        if !writes_work {
            // Nothing is charged, so this line is what says why the documents wait.
            tracing::warn!(
                kind,
                documents = pass.suspects.len(),
                code = %pass.suspects[0].1,
                "search documents could not be written and are held back"
            );
        }
        for (id, code) in std::mem::take(&mut pass.suspects) {
            let code = if writes_work {
                "search_document_failed".into()
            } else {
                code
            };
            pass.failed.insert(id, code);
        }
    }

    /// Some document of the kind that is none of the suspects, to see whether the index takes a write.
    async fn another_document(&self, kind: &str, suspects: &[(Uuid, String)]) -> Option<Built> {
        let limit = i64::try_from(suspects.len()).ok()?.saturating_add(1);
        let mut conn = self.pool.acquire().await.ok()?;
        // From a random place first, so that it is not always the same one.
        for after in [Some(Uuid::new_v4()), None] {
            let ids: Vec<Uuid> = docs::scan(&mut conn, kind, after, limit)
                .await
                .ok()?
                .into_iter()
                .filter(|id| suspects.iter().all(|(suspect, _)| suspect != id))
                .collect();
            let built = docs::build(&mut conn, kind, &ids, &self.limits)
                .await
                .ok()?;
            if let Some(item) = built.into_iter().find(|item| item.doc.is_some()) {
                return Some(item);
            }
        }
        None
    }

    pub async fn backfill_all(&self) -> Result<Vec<String>, CoreError> {
        self.ensure().await?;
        let mut finished = Vec::new();
        for kind in KINDS {
            let state = self.state(kind).await?;
            if state.building_index.is_some() {
                match self.backfill(kind).await {
                    Ok(()) => finished.push((*kind).to_owned()),
                    Err(error) => {
                        let code = match &error {
                            CoreError::Internal(code) => code.clone(),
                            _ => "search_backfill_failed".into(),
                        };
                        sqlx::query("UPDATE penfii.search_index_state SET last_error_code=$2, updated_at=now() WHERE kind=$1")
                            .bind(kind)
                            .bind(&code)
                            .execute(&self.pool)
                            .await?;
                        return Err(error);
                    }
                }
            }
        }
        Ok(finished)
    }

    /// Scans PostgreSQL, bulk-loads the index under construction, verifies it and promotes it.
    /// Re-running is harmless: ids are deterministic and writes carry a version.
    pub async fn backfill(&self, kind: &str) -> Result<(), CoreError> {
        let state = self.state(kind).await?;
        let Some(building) = state.building_index.clone() else {
            return Ok(());
        };
        let checkpoint: Value =
            sqlx::query_scalar("SELECT checkpoint FROM penfii.search_index_state WHERE kind=$1")
                .bind(kind)
                .fetch_one(&self.pool)
                .await?;
        let mut after: Option<Uuid> = checkpoint["after"].as_str().and_then(|s| s.parse().ok());
        // The source keeps changing while we scan. The finished index must hold a count that lies
        // between the source count before the scan and after it.
        let expected_before = {
            let mut conn = self.pool.acquire().await?;
            docs::source_count(&mut conn, kind).await?
        };
        loop {
            let mut conn = self.pool.acquire().await?;
            let ids = docs::scan(&mut conn, kind, after, 500).await?;
            if ids.is_empty() {
                break;
            }
            let built = docs::build(&mut conn, kind, &ids, &self.limits).await?;
            drop(conn);
            self.write_one_index(&building, built).await?;
            after = ids.last().copied();
            sqlx::query("UPDATE penfii.search_index_state SET checkpoint=$2, updated_at=now() WHERE kind=$1")
                .bind(kind)
                .bind(json!({"after": after}))
                .execute(&self.pool)
                .await?;
        }
        // Verify: the same number of documents as indexable rows.
        self.client
            .admin(Method::POST, &format!("/{building}/_refresh"), None)
            .await
            .map_err(map_os)?;
        let (_, count) = self
            .client
            .admin(Method::GET, &format!("/{building}/_count"), None)
            .await
            .map_err(map_os)?;
        let indexed = count["count"].as_i64().unwrap_or(-1);
        let mut conn = self.pool.acquire().await?;
        let expected_after = docs::source_count(&mut conn, kind).await?;
        drop(conn);
        let (low, high) = (
            expected_before.min(expected_after),
            expected_before.max(expected_after),
        );
        if indexed < low || indexed > high {
            // Live events may land between the scan and the count; look once more.
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            self.client
                .admin(Method::POST, &format!("/{building}/_refresh"), None)
                .await
                .map_err(map_os)?;
            let (_, count) = self
                .client
                .admin(Method::GET, &format!("/{building}/_count"), None)
                .await
                .map_err(map_os)?;
            let again = count["count"].as_i64().unwrap_or(-1);
            let mut conn = self.pool.acquire().await?;
            let now = docs::source_count(&mut conn, kind).await?;
            drop(conn);
            let (low, high) = (low.min(now), high.max(now));
            if again < low || again > high {
                return Err(CoreError::Internal(format!(
                    "search_count_mismatch_{again}_{low}_{high}"
                )));
            }
        }
        self.promote(kind, &building).await
    }

    async fn write_one_index(&self, index: &str, built: Vec<Built>) -> Result<(), CoreError> {
        let mut lines = String::new();
        for item in &built {
            if let Some(doc) = &item.doc {
                let version = item.version;
                lines.push_str(&json!({"index": {"_index": index, "_id": item.id, "version": version, "version_type": "external_gte"}}).to_string());
                lines.push('\n');
                lines.push_str(&doc.to_string());
                lines.push('\n');
            }
        }
        if lines.is_empty() {
            return Ok(());
        }
        let mut last = 0;
        for _ in 0..3 {
            let response = self.client.bulk(lines.clone()).await.map_err(map_os)?;
            last = bulk_failures(&response);
            if last == 0 {
                return Ok(());
            }
        }
        Err(CoreError::Internal(format!(
            "search_bulk_items_failed_{last}"
        )))
    }

    async fn promote(&self, kind: &str, building: &str) -> Result<(), CoreError> {
        let state = self.state(kind).await?;
        let alias = self.client.alias(kind);
        let mut actions = Vec::new();
        if let Some(old) = &state.live_index
            && self.alias_points_at(kind, old).await?
        {
            // Only an index the alias is on can give it up: naming one that is gone (see `ensure`)
            // would make the whole alias change fail with index_not_found.
            actions.push(json!({"remove": {"index": old, "alias": alias}}));
        }
        actions.push(json!({"add": {"index": building, "alias": alias}}));
        let (status, body) = self
            .client
            .admin(
                Method::POST,
                "/_aliases",
                Some(&json!({"actions": actions})),
            )
            .await
            .map_err(map_os)?;
        if !(200..300).contains(&status) {
            return Err(CoreError::Internal(format!(
                "search_alias_{}",
                body["error"]["type"].as_str().unwrap_or("unknown")
            )));
        }
        sqlx::query(
            "UPDATE penfii.search_index_state SET live_index=$2, building_index=NULL, phase='READY', mapping_version=$3, checkpoint='{}'::jsonb, last_error_code=NULL, updated_at=now() WHERE kind=$1",
        )
        .bind(kind)
        .bind(building)
        .bind(version_of(kind))
        .execute(&self.pool)
        .await?;
        // Keep one previous generation; remove older ones.
        let pattern = format!("{}-v*-{}-*", self.client.config.prefix, kind);
        if let Ok((200, listing)) = self
            .client
            .admin(
                Method::GET,
                &format!("/_cat/indices/{pattern}?format=json&h=index"),
                None,
            )
            .await
            && let Some(items) = listing.as_array()
        {
            let mut names: Vec<String> = items
                .iter()
                .filter_map(|i| i["index"].as_str().map(str::to_owned))
                .filter(|n| n != building && Some(n) != state.live_index.as_ref())
                .collect();
            names.sort();
            for name in names {
                let _ = self
                    .client
                    .admin(Method::DELETE, &format!("/{name}"), None)
                    .await;
            }
        }
        Ok(())
    }

    pub async fn delete_everything_for_tests(&self) {
        let _ = self
            .client
            .admin(
                Method::DELETE,
                &format!("/{}-*", self.client.config.prefix),
                None,
            )
            .await;
        let _ = sqlx::query("DELETE FROM penfii.search_index_state")
            .execute(&self.pool)
            .await;
    }
}

/// What one pass over the objects of one kind has learned.
#[derive(Default)]
struct Pass {
    /// Error code of each object that failed.
    failed: HashMap<Uuid, String>,
    /// Failures that could be the service's or the document's own.
    suspects: Vec<(Uuid, String)>,
    /// The bulk lines of an object that was written.
    written: Option<String>,
    failures_in_a_row: u32,
    last_code: String,
}

/// After this many requests failing as a whole with none succeeding in between, the rest of the kind is not sent: the
/// halving of one batch needs fewer to reach a document that works.
const GIVE_UP_AFTER: u32 = 16;

/// The bulk size at which a batch is sent in more than one request.
const BULK_BYTES: usize = 5 * 1024 * 1024;

/// The bulk lines of one object, for every index it is written to.
fn bulk_lines(targets: &[String], item: &Built) -> String {
    let mut lines = String::new();
    for target in targets {
        let version = item.version;
        match &item.doc {
            Some(doc) => {
                lines.push_str(&json!({"index": {"_index": target, "_id": item.id, "version": version, "version_type": "external_gte"}}).to_string());
                lines.push('\n');
                lines.push_str(&doc.to_string());
                lines.push('\n');
            }
            None => {
                lines.push_str(&json!({"delete": {"_index": target, "_id": item.id, "version": version, "version_type": "external_gte"}}).to_string());
                lines.push('\n');
            }
        }
    }
    lines
}

/// The status of one bulk item that was not applied and was not already done: 409 says a newer version is there, and
/// 404 says of a delete that there is nothing to delete. A 404 of a write says the index is not there.
fn item_failure(item: &Value) -> Option<u64> {
    let (action, body) = item.as_object().and_then(|o| o.iter().next()).unzip();
    let status = body.and_then(|body| body["status"].as_u64()).unwrap_or(0);
    let done = (200..300).contains(&status)
        || status == 409
        || (status == 404 && action.is_some_and(|action| action == "delete"));
    (!done).then_some(status)
}

fn bulk_failures(response: &Value) -> usize {
    if response["errors"] != json!(true) {
        return 0;
    }
    response["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| item_failure(item).is_some())
                .count()
        })
        .unwrap_or(1)
}

/// The objects of a bulk response's failed items, each once. An object written to two indices is poison if either says
/// so.
fn failed_items(response: &Value) -> HashMap<Uuid, Failure> {
    let mut failed = HashMap::new();
    if response["errors"] != json!(true) {
        return failed;
    }
    for item in response["items"].as_array().into_iter().flatten() {
        let Some(status) = item_failure(item) else {
            continue;
        };
        let id = item
            .as_object()
            .and_then(|o| o.values().next())
            .and_then(|body| body["_id"].as_str()?.parse::<Uuid>().ok());
        let Some(id) = id else { continue };
        let class = Failure::of_item(status);
        let kept = failed.entry(id).or_insert(class);
        if class == Failure::Poison {
            *kept = class;
        }
    }
    failed
}

/// The Search consumer: it only learns *which object changed* and rebuilds that object's
/// document from PostgreSQL, so create, edit, restore and a repeated event are the same step.
pub struct SearchConsumer {
    pub indexer: Arc<Indexer>,
    /// How long after an outage was seen, or after a probe that failed, before OpenSearch is asked again.
    probe_after: Duration,
    /// Set while the consumer is paused: when to ask next.
    paused_until: Mutex<Option<Instant>>,
}

/// The pause between two probes of an OpenSearch that cannot be used.
const PROBE_AFTER: Duration = Duration::from_secs(5);

impl SearchConsumer {
    pub fn new(indexer: Arc<Indexer>) -> Self {
        Self {
            indexer,
            probe_after: PROBE_AFTER,
            paused_until: Mutex::new(None),
        }
    }

    /// Tests use zero, to have the probe asked on every round.
    pub fn probing_after(mut self, pause: Duration) -> Self {
        self.probe_after = pause;
        self
    }

    fn pause(&self) -> std::sync::MutexGuard<'_, Option<Instant>> {
        self.paused_until
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn went_down(&self, code: &str) {
        let mut paused = self.pause();
        if paused.is_none() {
            tracing::warn!(code, "search indexing is paused: OpenSearch cannot be used");
        }
        *paused = Some(Instant::now() + self.probe_after);
    }

    /// The codes that say nothing about a document: see [`Failure::Service`].
    fn service_code(code: &str) -> bool {
        matches!(
            code,
            "search_unavailable"
                | "search_bulk_item_unavailable"
                | "search_index_missing"
                | "search_bulk_answer_unreadable"
        ) || code
            .strip_prefix("search_rejected_")
            .and_then(|rest| rest.split('_').next())
            .and_then(|status| status.parse::<u16>().ok())
            .is_some_and(|status| !matches!(status, 400 | 413))
    }
}

impl ExternalConsumer for SearchConsumer {
    fn name(&self) -> &'static str {
        "search"
    }

    fn accepts(&self, kind: &str) -> bool {
        if kind.starts_with("ticket.") {
            return !(kind.starts_with("ticket.dependency_")
                || kind.starts_with("ticket.related_")
                || kind == "ticket.sprint_changed"
                || kind == "ticket.milestones_changed");
        }
        if kind.starts_with("doc.") {
            // Visibility, participants and reference rows are decided in PostgreSQL at read time;
            // nothing in the index depends on them.
            return !matches!(
                kind,
                "doc.visibility_changed"
                    | "doc.participants_changed"
                    | "doc.targets_changed"
                    | "doc.version_created"
                    | "doc.layout_changed"
            );
        }
        // A retired file (a deleted Doc comment takes its files with it) leaves the index.
        if kind == "storage.file_delete" {
            return true;
        }
        [
            "message.", "file.", "channel.", "project.", "team.", "view.",
        ]
        .iter()
        .any(|prefix| kind.starts_with(prefix))
    }

    fn handle<'a>(&'a self, _pool: &'a PgPool, event: &'a EventRow) -> HandlerFuture<'a> {
        Box::pin(async move { self.indexer.apply(event).await })
    }

    fn handle_batch<'a>(
        &'a self,
        _pool: &'a PgPool,
        events: &'a [EventRow],
    ) -> Option<BatchFuture<'a>> {
        Some(Box::pin(async move {
            let (results, down) = self.indexer.apply_batch(events).await;
            if let Some(code) = down.filter(|code| Self::service_code(code)) {
                self.went_down(&code);
            }
            results
        }))
    }

    fn is_outage(&self, error: &CoreError) -> bool {
        matches!(error, CoreError::Internal(code) if Self::service_code(code))
    }

    fn is_down(&self) -> bool {
        self.pause().is_some()
    }

    /// While paused nothing is claimed: OpenSearch is asked whether it answers, and no more often than the pause.
    fn ready(&self) -> ReadyFuture<'_> {
        Box::pin(async move {
            let until = *self.pause();
            let Some(until) = until else { return true };
            if Instant::now() < until {
                return false;
            }
            let answers = self.indexer.answers().await;
            let mut paused = self.pause();
            if answers {
                *paused = None;
                tracing::info!("search indexing goes on: OpenSearch answers again");
            } else {
                *paused = Some(Instant::now() + self.probe_after);
            }
            answers
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 404 is done for a delete only: for a write it says the index is missing, which is the service's failure.
    #[test]
    fn a_missing_index_fails_a_write_and_not_a_delete() {
        let id = Uuid::new_v4();
        let answer =
            |action: &str| json!({"errors": true, "items": [{action: {"_id": id, "status": 404}}]});
        assert!(failed_items(&answer("delete")).is_empty());
        assert_eq!(
            failed_items(&answer("index")).get(&id),
            Some(&Failure::Service)
        );
        assert_eq!(bulk_failures(&answer("index")), 1);
        assert_eq!(bulk_failures(&answer("delete")), 0);
    }

    #[test]
    fn only_what_says_nothing_about_a_document_is_an_outage() {
        for code in [
            "search_unavailable",
            "search_bulk_item_unavailable",
            "search_index_missing",
            "search_rejected_403_cluster_block_exception",
        ] {
            assert!(SearchConsumer::service_code(code), "{code}");
        }
        for code in [
            "search_bulk_item_failed",
            "search_build_failed",
            "search_rejected_400_unknown",
            "search_rejected_413_unknown",
            "db_unavailable",
        ] {
            assert!(!SearchConsumer::service_code(code), "{code}");
        }
    }
}
