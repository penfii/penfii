//! What the process counts for `/metrics` (PFI-339). Counting is an atomic addition: it never waits, never fails and
//! needs no database. A label is one of a fixed list of words; no id, name, path or text of a person gets here.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use sqlx::PgPool;
use tokio::time::Instant;

#[derive(Debug, Default)]
pub struct Counter(AtomicU64);

impl Counter {
    pub fn add(&self, count: u64) {
        self.0.fetch_add(count, Relaxed);
    }

    pub fn one(&self) {
        self.add(1);
    }

    pub fn get(&self) -> u64 {
        self.0.load(Relaxed)
    }
}

/// The upper bounds of a histogram, in seconds.
const BOUNDS: [f64; 10] = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0];

#[derive(Debug, Default)]
pub struct Histogram {
    /// One per bound, and one for what took longer.
    buckets: [Counter; BOUNDS.len() + 1],
    micros: Counter,
}

impl Histogram {
    pub fn record(&self, took: Duration) {
        let seconds = took.as_secs_f64();
        let bucket = BOUNDS.partition_point(|bound| *bound < seconds);
        self.buckets[bucket].one();
        self.micros
            .add(u64::try_from(took.as_micros()).unwrap_or(u64::MAX));
    }

    pub fn count(&self) -> u64 {
        self.buckets.iter().map(Counter::get).sum()
    }
}

/// One value for each word of a label.
#[derive(Debug)]
pub struct Family<T: 'static, const N: usize> {
    words: &'static [&'static str; N],
    values: [T; N],
}

impl<T: Default, const N: usize> Family<T, N> {
    fn new(words: &'static [&'static str; N]) -> Self {
        Self {
            words,
            values: std::array::from_fn(|_| T::default()),
        }
    }

    pub fn get(&self, word: &str) -> Option<&T> {
        let known = self.words.iter().position(|known| *known == word)?;
        self.values.get(known)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'static str, &T)> {
        self.words.iter().copied().zip(&self.values)
    }
}

impl<const N: usize> Family<Counter, N> {
    /// Counts nothing for a word that is not in the list, so that no other word becomes a label.
    pub fn add(&self, word: &str, count: u64) {
        if let Some(counter) = self.get(word) {
            counter.add(count);
        }
    }
}

/// The areas of the API.
pub const GROUPS: [&str; 11] = [
    "work", "docs", "chat", "files", "search", "account", "admin", "mcp", "oauth", "ws", "other",
];
pub const CLASSES: [&str; 5] = ["2xx", "3xx", "4xx", "429", "5xx"];
pub const DB_ERRORS: [&str; 6] = [
    "pool_timeout",
    "lock_not_available",
    "deadlock",
    "statement_timeout",
    "storage_full",
    "connection",
];
pub const SOCKETS: [&str; 4] = ["conversation", "project", "user", "doc"];
pub const MCP_OUTCOMES: [&str; 5] = ["ok", "denied", "rate_limited", "conflict", "error"];
/// The consumers of `crate::consumers`; a test compares the two.
pub const CONSUMERS: [&str; 8] = [
    "watch",
    "inbox",
    "team_live",
    "automation",
    "doc_live",
    "work_live",
    "storage",
    "search",
];

/// Requests by status class.
pub type Classes = [Counter; CLASSES.len()];

#[derive(Debug)]
pub struct Metrics {
    requests: Family<Classes, 11>,
    /// To the head of the answer.
    request_seconds: Family<Histogram, 11>,
    pub pool_probe: Histogram,
    /// Connections of this role that wait for a lock; -1 before the first reading.
    pub lock_waiting: AtomicI64,
    pub delivered: Family<Counter, 8>,
    pub delivery_failures: Family<Counter, 8>,
    pub sockets_opened: Family<Counter, 4>,
    pub sockets_lagged: Family<Counter, 4>,
    pub mcp_calls: Family<Counter, 5>,
}

impl Default for Metrics {
    fn default() -> Self {
        Self {
            requests: Family::new(&GROUPS),
            request_seconds: Family::new(&GROUPS),
            pool_probe: Histogram::default(),
            lock_waiting: AtomicI64::new(-1),
            delivered: Family::new(&CONSUMERS),
            delivery_failures: Family::new(&CONSUMERS),
            sockets_opened: Family::new(&SOCKETS),
            sockets_lagged: Family::new(&SOCKETS),
            mcp_calls: Family::new(&MCP_OUTCOMES),
        }
    }
}

/// The errors of the database, counted where one becomes a `CoreError`: there is nothing to hand a counter to, so they
/// are the whole process's.
pub static DATABASE_ERRORS: LazyLock<Family<Counter, 6>> =
    LazyLock::new(|| Family::new(&DB_ERRORS));

pub(crate) fn count_database_error(error: &sqlx::Error) {
    let kind = match error {
        sqlx::Error::PoolTimedOut => "pool_timeout",
        sqlx::Error::PoolClosed | sqlx::Error::WorkerCrashed | sqlx::Error::Io(_) => "connection",
        sqlx::Error::Database(db) => match db.code().as_deref() {
            Some("55P03") => "lock_not_available",
            Some("40P01") => "deadlock",
            Some("57014") => "statement_timeout",
            Some("53100") => "storage_full",
            Some("53300" | "57P01" | "57P03" | "25P03" | "25P04") => "connection",
            Some(code) if code.starts_with("08") => "connection",
            _ => return,
        },
        _ => return,
    };
    DATABASE_ERRORS.add(kind, 1);
}

/// How often the connection pool and the locks are looked at.
pub const SAMPLE: Duration = Duration::from_secs(10);

impl Metrics {
    /// One answered request. `took` is `None` for what stays open: a socket, a stream of events.
    pub fn request(&self, group: &str, status: u16, took: Option<Duration>) {
        let class = match status {
            429 => 3,
            100..=299 => 0,
            300..=399 => 1,
            400..=499 => 2,
            _ => 4,
        };
        if let Some(classes) = self.requests.get(group) {
            classes[class].one();
        }
        if let (Some(took), Some(seconds)) = (took, self.request_seconds.get(group)) {
            seconds.record(took);
        }
    }

    /// Takes one connection as a request does, measures the wait for it, and counts who waits for a lock.
    pub async fn sample(&self, pool: &PgPool) -> Result<(), crate::CoreError> {
        let started = Instant::now();
        let connection = pool.acquire().await;
        self.pool_probe.record(started.elapsed());
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND usename = current_user AND wait_event_type = 'Lock'",
        )
        .fetch_one(&mut *connection?)
        .await?;
        self.lock_waiting.store(waiting, Relaxed);
        Ok(())
    }
}

/// Takes a sample every [`SAMPLE`] for the life of the process.
pub fn spawn(pool: PgPool, metrics: Arc<Metrics>) -> tokio::task::JoinHandle<()> {
    crate::lifecycle::spawn_worker("metrics", async move {
        while !crate::lifecycle::stopping() {
            if let Err(error) = crate::lifecycle::guarded("metrics", metrics.sample(&pool)).await {
                // Nothing is known about the locks now.
                metrics.lock_waiting.store(-1, Relaxed);
                tracing::warn!(?error, "the database could not be sampled");
            }
            crate::lifecycle::pause(SAMPLE).await;
        }
    })
}

/// The Prometheus text format, version 0.0.4.
#[derive(Default)]
pub struct Page {
    families: BTreeMap<&'static str, (&'static str, String)>,
}

impl Page {
    fn family(&mut self, name: &'static str, kind: &'static str) -> &mut String {
        &mut self
            .families
            .entry(name)
            .or_insert_with(|| (kind, String::new()))
            .1
    }

    fn put(
        &mut self,
        name: &'static str,
        kind: &'static str,
        labels: &[(&str, &str)],
        value: impl std::fmt::Display,
    ) {
        let labels = braces(labels);
        let _ = writeln!(self.family(name, kind), "penfii_{name}{labels} {value}");
    }

    pub fn gauge(&mut self, name: &'static str, labels: &[(&str, &str)], value: i64) {
        self.put(name, "gauge", labels, value);
    }

    pub fn counter(&mut self, name: &'static str, labels: &[(&str, &str)], value: u64) {
        self.put(name, "counter", labels, value);
    }

    pub fn histogram(
        &mut self,
        name: &'static str,
        labels: &[(&str, &str)],
        histogram: &Histogram,
    ) {
        // Read once, so that the count is the sum of the buckets however many are added meanwhile.
        let counts = histogram.buckets.each_ref().map(Counter::get);
        let sum = histogram.micros.get() as f64 / 1e6;
        let text = self.family(name, "histogram");
        let mut total = 0;
        for (index, count) in counts.iter().enumerate() {
            total += count;
            let bound = BOUNDS
                .get(index)
                .map_or_else(|| "+Inf".to_owned(), f64::to_string);
            let mut labels = labels.to_vec();
            labels.push(("le", &bound));
            let _ = writeln!(text, "penfii_{name}_bucket{} {total}", braces(&labels));
        }
        let labels = braces(labels);
        let _ = writeln!(text, "penfii_{name}_sum{labels} {sum}");
        let _ = writeln!(text, "penfii_{name}_count{labels} {total}");
    }

    pub fn finish(self) -> String {
        let mut page = String::new();
        for (name, (kind, samples)) in self.families {
            let _ = write!(page, "# TYPE penfii_{name} {kind}\n{samples}");
        }
        page
    }
}

fn braces(labels: &[(&str, &str)]) -> String {
    if labels.is_empty() {
        return String::new();
    }
    let labels: Vec<String> = labels.iter().map(|(k, v)| format!("{k}=\"{v}\"")).collect();
    format!("{{{}}}", labels.join(","))
}

impl Metrics {
    pub fn write(&self, page: &mut Page) {
        for (group, classes) in self.requests.iter() {
            for (class, count) in CLASSES.iter().zip(classes) {
                let labels = [("group", group), ("class", *class)];
                page.counter("http_requests_total", &labels, count.get());
            }
        }
        for (group, seconds) in self.request_seconds.iter().filter(|(g, _)| *g != "ws") {
            page.histogram(
                "http_request_duration_seconds",
                &[("group", group)],
                seconds,
            );
        }
        for (kind, count) in DATABASE_ERRORS.iter() {
            page.counter("db_errors_total", &[("kind", kind)], count.get());
        }
        page.histogram("db_pool_probe_seconds", &[], &self.pool_probe);
        let waiting = self.lock_waiting.load(Relaxed);
        if waiting >= 0 {
            page.gauge("db_lock_waiting", &[], waiting);
        }
        for (name, label, counts) in [
            ("ws_opened_total", "kind", &self.sockets_opened),
            ("ws_lagged_total", "kind", &self.sockets_lagged),
        ] {
            for (word, count) in counts.iter() {
                page.counter(name, &[(label, word)], count.get());
            }
        }
        for (name, counts) in [
            ("deliveries_done_total", &self.delivered),
            ("delivery_failures_total", &self.delivery_failures),
        ] {
            for (word, count) in counts.iter() {
                page.counter(name, &[("consumer", word)], count.get());
            }
        }
        for (outcome, count) in self.mcp_calls.iter() {
            page.counter("mcp_calls_total", &[("outcome", outcome)], count.get());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_histogram_counts_each_time_once_up_to_its_bound() {
        let times = Histogram::default();
        for millis in [1, 10, 11, 9_999, 10_000, 60_000] {
            times.record(Duration::from_millis(millis));
        }
        let mut page = Page::default();
        page.histogram("t", &[("k", "v")], &times);
        let text = page.finish();
        for line in [
            "# TYPE penfii_t histogram",
            "penfii_t_bucket{k=\"v\",le=\"0.01\"} 2",
            "penfii_t_bucket{k=\"v\",le=\"0.025\"} 3",
            "penfii_t_bucket{k=\"v\",le=\"10\"} 5",
            "penfii_t_bucket{k=\"v\",le=\"+Inf\"} 6",
            "penfii_t_sum{k=\"v\"} 80.021",
            "penfii_t_count{k=\"v\"} 6",
        ] {
            assert!(text.lines().any(|l| l == line), "{line}\n{text}");
        }
    }
}
