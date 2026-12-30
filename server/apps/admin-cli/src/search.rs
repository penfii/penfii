//! `search-status`, `search-verify` and `search-reindex`. `docker/scripts/restore-rehearsal.sh` reads the lines of the first.

use super::fail;
use sqlx::PgPool;

fn search_engine(pool: &PgPool) -> penfii_core::search::SearchEngine {
    let config = match penfii_core::search::client::OsConfig::from_env() {
        Ok(Some(config)) => config,
        Ok(None) => fail("PENFII_OPENSEARCH_URL is required"),
        Err(error) => fail(error),
    };
    let client = penfii_core::search::client::OsClient::new(config)
        .unwrap_or_else(|error| fail(format!("search client: {error}")));
    penfii_core::search::SearchEngine::new(pool.clone(), client)
}

pub(crate) async fn search_status(pool: &PgPool) {
    let engine = search_engine(pool);
    // What could not be read is said and ends the command with an error: an empty answer would look like
    // "nothing is waiting".
    let mut unread = false;
    let mut report = |what: &str, error: String| {
        eprintln!("{what}: could not be read ({error})");
        unread = true;
    };
    match engine.indexer.owner_id().await {
        Ok(owner) => println!(
            "prefix={} owner={owner}",
            engine.indexer.client.config.prefix
        ),
        Err(error) => report("index owner", format!("{error:?}")),
    }
    if let Err(error) = engine.indexer.check_prefix().await {
        println!("prefix check: {error:?}");
    }
    match engine.indexer.states().await {
        Ok(states) => {
            for state in states {
                println!(
                    "{:8} phase={} live={} building={} error={}",
                    state.kind,
                    state.phase,
                    state.live_index.as_deref().unwrap_or("-"),
                    state.building_index.as_deref().unwrap_or("-"),
                    state.last_error_code.as_deref().unwrap_or("-")
                );
            }
        }
        Err(error) => report("index state", format!("{error:?}")),
    }
    // Deliveries still to be made, and for how long the oldest due one has waited (as /readyz reads it).
    let pending: Result<Vec<(String, i64)>, _> = sqlx::query_as(&format!(
        "SELECT consumer, count(*) FROM penfii.consumer_receipts WHERE {}
                 GROUP BY consumer ORDER BY consumer",
        penfii_core::events::UNFINISHED
    ))
    .fetch_all(pool)
    .await;
    let waits = penfii_core::health::read(pool).await;
    match (pending, waits) {
        (Ok(pending), Ok(snapshot)) => {
            for (consumer, count) in pending {
                let waited = snapshot
                    .consumers
                    .iter()
                    .find(|w| w.consumer == consumer)
                    .map_or(0, |w| w.oldest_waiting_seconds);
                println!("pending deliveries: {consumer} {count}, oldest due for {waited}s");
            }
        }
        (Err(error), _) => report("pending deliveries", error.to_string()),
        (_, Err(error)) => report("pending deliveries", format!("{error:?}")),
    }
    match penfii_core::search::drift::check(&engine.indexer).await {
        Ok(check) => {
            let note = if check.pending > 0 {
                format!(
                    " (not comparable: {} deliveries are pending)",
                    check.pending
                )
            } else if check.moved {
                " (not comparable: something changed while counting; run again)".into()
            } else {
                String::new()
            };
            for count in &check.kinds {
                let differs = check.drift().any(|d| d.kind == count.kind);
                println!(
                    "index count: {:8} database={} index={}{}{note}",
                    count.kind,
                    count.expected,
                    count.indexed,
                    if differs { " DIFFERS" } else { "" }
                );
            }
        }
        // A restored database has ready indices that OpenSearch does not hold yet: a finding, not a
        // failure to read (the restore rehearsal runs this before search-reindex).
        Err(penfii_core::CoreError::Internal(code)) if code == "search_index_missing" => {
            println!("index count: an index is missing (run search-reindex)");
        }
        Err(error) => report("index count", format!("{error:?}")),
    }
    let dead: Result<Vec<(String, i64)>, _> = sqlx::query_as(
                "SELECT consumer, count(*) FROM penfii.consumer_receipts WHERE state='DEAD' GROUP BY consumer",
            )
            .fetch_all(pool)
            .await;
    match dead {
        Ok(dead) => {
            for (consumer, count) in dead {
                println!("dead deliveries: {consumer} {count}");
            }
        }
        Err(error) => report("dead deliveries", error.to_string()),
    }
    if unread {
        std::process::exit(1);
    }
}

/// Exit status: 0 the index agrees (or was made to), 3 it differs.
pub(crate) async fn search_verify(pool: &PgPool, kind: Option<String>, repair: bool) -> i32 {
    use penfii_core::search::verify;
    let engine = search_engine(pool);
    let config = penfii_core::knowledge::KnowledgeConfig::from_env().unwrap_or_else(|e| fail(e));
    // The builder must cut documents as the server that indexes them does, or each long one looks old.
    let indexer = (*engine.indexer).clone().with_limits((&config).into());
    let kinds: Vec<&str> = match kind.as_deref() {
        Some(one) => vec![one],
        None => penfii_core::search::mapping::KINDS.to_vec(),
    };
    let pending = verify::pending(&indexer)
        .await
        .unwrap_or_else(|error| fail(format!("search-verify: {error:?}")));
    if pending > 0 {
        println!(
            "note: {pending} changes wait for the index; a difference below may only be a delay"
        );
    }
    let mut differs = false;
    let mut failed = false;
    for kind in kinds {
        let report = match verify::verify(&indexer, kind, repair).await {
            Ok(report) => report,
            Err(error) => {
                eprintln!("{kind}: could not be compared ({error:?})");
                failed = true;
                continue;
            }
        };
        let count = |wanted| report.found.iter().filter(|(_, d)| *d == wanted).count();
        println!(
            "{kind}: checked={} missing={} left-over={} old={}",
            report.checked,
            count(verify::Difference::Missing),
            count(verify::Difference::LeftOver),
            count(verify::Difference::Old),
        );
        for (id, difference) in &report.found {
            println!("  {} {id}", difference.word());
        }
        if repair && !report.found.is_empty() {
            println!(
                "{kind}: repaired={} remaining={}",
                report.found.len().saturating_sub(report.remaining.len()),
                report.remaining.len()
            );
            for (id, difference) in &report.remaining {
                println!("  remaining {} {id}", difference.word());
            }
        }
        differs |= if repair {
            !report.remaining.is_empty()
        } else {
            !report.found.is_empty()
        };
    }
    match (failed, differs) {
        (true, _) => 1,
        (false, true) => 3,
        (false, false) => 0,
    }
}

pub(crate) async fn search_reindex(pool: &PgPool, kind: Option<String>) {
    let engine = search_engine(pool);
    let kinds: Vec<&str> = match kind.as_deref() {
        Some(one) => vec![one],
        None => penfii_core::search::mapping::KINDS.to_vec(),
    };
    for kind in kinds {
        if let Err(error) = engine.indexer.request_reindex(kind).await {
            fail(format!("{kind}: {error:?}"));
        }
    }
    let done = engine
        .indexer
        .backfill_all()
        .await
        .unwrap_or_else(|error| fail(format!("reindex failed: {error:?}")));
    println!("rebuilt: {}", done.join(", "));
}
