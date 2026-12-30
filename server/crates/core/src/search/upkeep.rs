//! What must not stay in OpenSearch, and what an index of an earlier version still needs (PFI-366, PFI-367).
//!
//! PostgreSQL is the source and every index can be built from it again, so an index that no longer answers searches is of
//! no use; it holds what has been deleted since. The maintenance task calls this when it starts, after an index took over
//! (here or in another process, as with `admin-cli search-reindex`) and once an hour. Nothing here stops the server, a search or a build: what fails is logged and done later.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use reqwest::Method;
use serde_json::{Value, json};

use super::index::{Indexer, map_os};
use super::mapping::{KINDS, REFRESH_INTERVAL};
use crate::error::CoreError;

const HOURLY: Duration = Duration::from_secs(3600);
/// Something was left for later: a build is under way, or a request failed.
const SOON: Duration = Duration::from_secs(300);
/// After an index took over. A write that was already on its way to the old index when that was deleted makes OpenSearch
/// create it once more; no write takes longer than this.
const AFTER_PROMOTE: Duration = Duration::from_secs(60);

/// The kind and the time of an index that [`Indexer`] named under `prefix`. `None` for any other name, also one under a
/// longer prefix that begins the same.
fn generation<'a>(prefix: &str, name: &'a str) -> Option<(&'static str, &'a str)> {
    let rest = name.strip_prefix(prefix)?.strip_prefix("-v")?;
    let (version, rest) = rest.split_once('-')?;
    let (kind, made) = rest.split_once('-')?;
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let kind = *KINDS.iter().find(|known| **known == kind)?;
    (digits(version) && digits(made) && made.len() == 17).then_some((kind, made))
}

/// Whether `name` is one of the daily indices of OpenSearch's query-insights plugin: `top_queries-2026.12.30-01234`.
fn is_top_queries(name: &str) -> bool {
    name.strip_prefix("top_queries-").is_some_and(|rest| {
        rest.len() == 16
            && rest.bytes().enumerate().all(|(at, b)| match at {
                4 | 7 => b == b'.',
                10 => b == b'-',
                _ => b.is_ascii_digit(),
            })
    })
}

/// The last look of this process at the cluster.
#[derive(Default)]
pub(super) struct LastLook {
    /// When the next one is due; `None`: now.
    next: Option<Instant>,
    /// The live index of each kind at that time.
    live: Vec<Option<String>>,
}

impl Indexer {
    /// Whether a look at the cluster is due: at the start, and when the last one said so.
    pub(super) fn look_due(&self) -> bool {
        self.last_look().next.is_none_or(|at| Instant::now() >= at)
    }

    fn last_look(&self) -> std::sync::MutexGuard<'_, LastLook> {
        self.last_look
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Removes what no search uses any more, when that is due or an index took over since the last look.
    pub(super) async fn clean_up(&self) {
        let live =
            sqlx::query_scalar("SELECT live_index FROM penfii.search_index_state ORDER BY kind")
                .fetch_all(&self.pool)
                .await;
        let live: Vec<Option<String>> = match live {
            Ok(live) => live,
            Err(error) => {
                tracing::warn!(?error, "earlier search indices were not looked for");
                return;
            }
        };
        let promoted = self.last_look().live != live;
        if !promoted && !self.look_due() {
            return;
        }
        let mut wait = if promoted { AFTER_PROMOTE } else { HOURLY };
        match self.remove_old_generations().await {
            Ok(true) => {}
            Ok(false) => wait = wait.min(SOON),
            Err(error) => {
                tracing::warn!(?error, "earlier search indices were not removed");
                wait = wait.min(SOON);
            }
        }
        if let Err(error) = self.remove_recorded_queries().await {
            tracing::warn!(
                ?error,
                "the search words OpenSearch recorded were not removed"
            );
            wait = wait.min(SOON);
        }
        *self.last_look() = LastLook {
            next: Some(Instant::now() + wait),
            live,
        };
    }

    /// Gives the live indices of earlier versions the refresh interval that new ones get. One that an operator set stays.
    pub async fn set_refresh_interval(&self) -> Result<(), CoreError> {
        for kind in KINDS {
            for index in self.alias_targets(kind).await? {
                let path = format!("/{index}/_settings");
                let (status, body) = self
                    .client
                    .admin(
                        Method::GET,
                        &format!("{path}/index.refresh_interval?flat_settings=true"),
                        None,
                    )
                    .await
                    .map_err(map_os)?;
                if status != 200 {
                    return Err(CoreError::Internal(format!("search_settings_{status}")));
                }
                match body[&index]["settings"]["index.refresh_interval"].as_str() {
                    None | Some("-1") => self.refresh_every_second(&index).await?,
                    Some(_) => {}
                }
            }
        }
        Ok(())
    }

    pub(super) async fn refresh_every_second(&self, index: &str) -> Result<(), CoreError> {
        let (status, _) = self
            .client
            .admin(
                Method::PUT,
                &format!("/{index}/_settings"),
                Some(&json!({"index": {"refresh_interval": REFRESH_INTERVAL}})),
            )
            .await
            .map_err(map_os)?;
        match status {
            200 => Ok(()),
            other => Err(CoreError::Internal(format!("search_settings_{other}"))),
        }
    }

    /// Deletes the generations older than the one that answers searches. `false`: some kind was left for later.
    ///
    /// The alias in OpenSearch says which index answers; a database restored from a backup can name another one. So
    /// nothing is deleted of a kind unless both name the same index, nothing while an index of the kind is being built or
    /// taking over (in any process: `building_index` is set until the switch is recorded), and nothing that is not older:
    /// an index another process has just created is not in the database yet.
    pub async fn remove_old_generations(&self) -> Result<bool, CoreError> {
        let prefix = &self.client.config.prefix;
        let (status, listing) = self
            .client
            .admin(Method::GET, &format!("/{prefix}-v*/_alias"), None)
            .await
            .map_err(map_os)?;
        let Some(listing) = listing.as_object().filter(|_| status == 200) else {
            return Err(CoreError::Internal(format!("search_index_list_{status}")));
        };
        let mut kinds: BTreeMap<&str, Vec<(&str, &str, bool)>> = BTreeMap::new();
        for (name, index) in listing {
            if let Some((kind, made)) = generation(prefix, name) {
                let answers = index["aliases"].get(self.client.alias(kind)).is_some();
                kinds.entry(kind).or_default().push((name, made, answers));
            }
        }
        let owner = self.owner_id().await?;
        let mut done = true;
        for (kind, indices) in kinds {
            // Read after the listing: what was built and took over since is newer than everything in it.
            let state = self.state(kind).await?;
            let live = indices
                .iter()
                .find(|(name, _, answers)| *answers && state.live_index.as_deref() == Some(*name));
            let (Some((_, live_made, _)), None) = (live, &state.building_index) else {
                done = false;
                continue;
            };
            for (name, _, answers) in indices.iter().filter(|(_, made, _)| made < live_made) {
                done &= self.remove_generation(kind, name, *answers, &owner).await?;
            }
        }
        Ok(done)
    }

    async fn remove_generation(
        &self,
        kind: &str,
        name: &str,
        answers: bool,
        owner: &str,
    ) -> Result<bool, CoreError> {
        let (status, body) = self
            .client
            .admin(
                Method::GET,
                &format!("/{name}/_mapping?filter_path=*.mappings._meta"),
                None,
            )
            .await
            .map_err(map_os)?;
        // Indices from before owners were recorded have none.
        let another = body[name]["mappings"]["_meta"]["owner"]
            .as_str()
            .is_some_and(|other| other != owner);
        if status != 200 || another {
            return Ok(status == 404);
        }
        if answers {
            // Up to v0.8.0 a rebuild after a restored backup left the alias on the index the database did not know.
            let action = json!({"remove": {"index": name, "alias": self.client.alias(kind)}});
            self.change_alias(vec![action]).await?;
        }
        let (status, _) = self
            .client
            .admin(Method::DELETE, &format!("/{name}"), None)
            .await
            .map_err(map_os)?;
        let gone = matches!(status, 200 | 404);
        if gone {
            tracing::info!(kind, index = %name, "removed an earlier search index");
        } else {
            tracing::warn!(kind, index = %name, status, "an earlier search index was not removed");
        }
        Ok(gone)
    }

    /// Up to v0.8.0 the OpenSearch image had the query-insights plugin, which keeps the slowest searches, with the words
    /// people looked for, for seven days. With the plugin gone nothing would ever delete them. A cluster that has it (one
    /// that Penfii shares) is left alone.
    pub async fn remove_recorded_queries(&self) -> Result<(), CoreError> {
        let list = async |path: &str, field: &str| -> Result<Vec<String>, CoreError> {
            let (status, rows) = self
                .client
                .admin(Method::GET, path, None)
                .await
                .map_err(map_os)?;
            let Some(rows) = rows.as_array().filter(|_| status == 200) else {
                return Err(CoreError::Internal(format!("search_list_{status}")));
            };
            Ok(rows
                .iter()
                .filter_map(|row| row[field].as_str().map(str::to_owned))
                .collect())
        };
        let recorded: Vec<String> =
            list("/_cat/indices/top_queries-*?format=json&h=index", "index")
                .await?
                .into_iter()
                .filter(|name| is_top_queries(name))
                .collect();
        if recorded.is_empty() {
            return Ok(());
        }
        let plugins = list("/_cat/plugins?format=json&h=component", "component").await?;
        if plugins.iter().any(|name| name.contains("query-insights")) {
            return Ok(());
        }
        for name in &recorded {
            let (status, _) = self
                .client
                .admin(Method::DELETE, &format!("/{name}"), None)
                .await
                .map_err(map_os)?;
            if !matches!(status, 200 | 404) {
                return Err(CoreError::Internal(format!("search_index_delete_{status}")));
            }
        }
        tracing::info!(
            indices = recorded.len(),
            "removed the search words that OpenSearch had recorded"
        );
        Ok(())
    }

    /// The indices the alias of `kind` is on.
    pub(super) async fn alias_targets(&self, kind: &str) -> Result<Vec<String>, CoreError> {
        let alias = self.client.alias(kind);
        let (status, body) = self
            .client
            .admin(Method::GET, &format!("/_alias/{alias}"), None)
            .await
            .map_err(map_os)?;
        match status {
            200 => Ok(body
                .as_object()
                .into_iter()
                .flatten()
                .map(|(index, _)| index.clone())
                .collect()),
            404 => Ok(Vec::new()),
            other => Err(CoreError::Internal(format!("search_alias_check_{other}"))),
        }
    }

    /// All of `actions` or none.
    pub(super) async fn change_alias(&self, actions: Vec<Value>) -> Result<(), CoreError> {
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
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_our_own_index_names_are_generations() {
        let made = "20261216010203004";
        for (name, kind) in [
            (format!("penfii-v3-ticket-{made}"), Some("ticket")),
            (format!("penfii-v14-file-{made}"), Some("file")),
            // Another installation whose prefix begins like ours.
            (format!("penfii-v2-v3-ticket-{made}"), None),
            (format!("penfii-v2test-v3-ticket-{made}"), None),
            (format!("penfii-dev-v3-ticket-{made}"), None),
            (format!("other-v3-ticket-{made}"), None),
            (format!("penfii-v3-invoice-{made}"), None),
            ("penfii-v3-ticket-mine".to_owned(), None),
            ("penfii-v3-ticket-2026".to_owned(), None),
            ("penfii-ticket".to_owned(), None),
        ] {
            let found = generation("penfii", &name);
            assert_eq!(found, kind.map(|kind| (kind, made)), "{name}");
        }
    }

    #[test]
    fn only_the_plugins_own_names_are_recorded_queries() {
        assert!(is_top_queries("top_queries-2026.12.30-01234"));
        for name in [
            "top_queries-2026.12.30",
            "top_queries-report",
            "top_queries-2026.12.30-0123a",
            "my-top_queries-2026.12.30-01234",
        ] {
            assert!(!is_top_queries(name), "{name}");
        }
    }
}
