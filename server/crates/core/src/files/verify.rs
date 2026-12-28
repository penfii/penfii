//! Do PostgreSQL and the object store agree (`admin-cli files-verify`, PFI-233)? It only reads and reports:
//! nothing is deleted or changed in either.
//!
//! The references are read before and after the bucket is listed, without a transaction across the listing, so
//! an upload or a deletion that happens meanwhile is not reported as a fault: a reference counts as missing only
//! when both readings have it, and an object as an orphan only when neither has it and it is older than the grace
//! period (an upload writes its bytes before its row names them).

use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::store::{Listed, ObjectStore, StoreError};
use crate::error::CoreError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Missing,
    SizeMismatch,
    Orphan,
    RetiredPresent,
}

impl Class {
    pub fn word(self) -> &'static str {
        match self {
            Class::Missing => "missing",
            Class::SizeMismatch => "sizeMismatch",
            Class::Orphan => "orphan",
            Class::RetiredPresent => "retiredPresent",
        }
    }
}

/// One object that is not as it should be. Keys hold ids only.
#[derive(Debug, Clone)]
pub struct Entry {
    pub class: Class,
    pub key: String,
    /// What the store holds, or what PostgreSQL expects for a missing file.
    pub bytes: Option<u64>,
    pub modified: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Counts {
    pub objects: u64,
    pub object_bytes: u64,
    /// Live references: files that are not deleted and not being uploaded, and profile photos.
    pub referenced: u64,
    /// Not in PostgreSQL but younger than the grace period.
    pub skipped_young: u64,
    pub orphans: u64,
    pub orphan_bytes: u64,
    pub orphan_uploads: u64,
    pub orphan_legacy: u64,
    pub orphan_avatars: u64,
    pub orphan_other: u64,
    pub retired: u64,
    pub retired_bytes: u64,
    pub delete_pending: u64,
    pub delete_dead: u64,
    pub delete_done: u64,
    pub missing_files: u64,
    pub missing_avatars: u64,
    pub size_mismatches: u64,
}

#[derive(Debug, Clone)]
pub struct Report {
    pub taken_at: DateTime<Utc>,
    pub grace: Duration,
    pub counts: Counts,
    pub entries: Vec<Entry>,
}

impl Report {
    /// Bytes that people can ask for are absent or wrong.
    pub fn damaged(&self) -> bool {
        self.counts.missing_files + self.counts.missing_avatars + self.counts.size_mismatches > 0
    }

    /// Objects that nothing needs are still there.
    pub fn leftovers(&self) -> bool {
        self.counts.orphans + self.counts.retired > 0
    }

    pub fn json(&self) -> Value {
        let c = &self.counts;
        json!({
            "takenAt": self.taken_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "graceHours": self.grace.as_secs() / 3600,
            "objects": c.objects,
            "objectBytes": c.object_bytes,
            "referenced": c.referenced,
            "skippedYoung": c.skipped_young,
            "orphan": {"count": c.orphans, "bytes": c.orphan_bytes, "byClass": {
                "upload": c.orphan_uploads, "legacy": c.orphan_legacy,
                "avatar": c.orphan_avatars, "other": c.orphan_other}},
            "retiredPresent": {"count": c.retired, "bytes": c.retired_bytes, "deletePending": c.delete_pending,
                "deleteDead": c.delete_dead, "deleteDone": c.delete_done},
            "missing": {"count": c.missing_files + c.missing_avatars, "files": c.missing_files,
                "avatars": c.missing_avatars},
            "sizeMismatch": {"count": c.size_mismatches},
        })
    }
}

#[derive(Debug, Clone, Copy)]
enum Reference {
    /// A file with bytes that must be there.
    File(u64),
    Avatar,
    /// A file that is still being uploaded.
    Uploading,
    /// A deleted file, with where its deletion stands.
    Retired(Deletion),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Deletion {
    Pending,
    Dead,
    Done,
}

async fn references(pool: &PgPool) -> Result<HashMap<String, Reference>, CoreError> {
    // A delivery that is not there any more was done: only finished receipts are removed.
    let rows = sqlx::query(
        "SELECT f.storage_key, f.byte_size, f.state, f.deleted_at IS NOT NULL AS deleted, d.dead, d.waiting
           FROM penfii.files f
           LEFT JOIN LATERAL (
                SELECT bool_or(r.state = 'DEAD') AS dead,
                       bool_or(r.state IN ('PENDING','RUNNING') OR (r.event_id IS NULL AND o.dispatched_at IS NULL
                               AND o.event_id IS NOT NULL)) AS waiting
                  FROM penfii.domain_events e
                  LEFT JOIN penfii.consumer_receipts r ON r.event_id = e.event_id AND r.consumer = 'storage'
                  LEFT JOIN penfii.outbox o ON o.event_id = e.event_id
                 WHERE f.deleted_at IS NOT NULL AND e.target_kind = 'FILE' AND e.target_id = f.id
                   AND e.event_kind = 'storage.file_delete') d ON true",
    )
    .fetch_all(pool)
    .await?;
    let mut all = HashMap::with_capacity(rows.len());
    for row in &rows {
        let reference = if row.try_get("deleted")? {
            Reference::Retired(if row.try_get::<Option<bool>, _>("dead")? == Some(true) {
                Deletion::Dead
            } else if row.try_get::<Option<bool>, _>("waiting")? == Some(true) {
                Deletion::Pending
            } else {
                Deletion::Done
            })
        } else if row.try_get::<String, _>("state")? == "UPLOADING" {
            Reference::Uploading
        } else {
            Reference::File(u64::try_from(row.try_get::<i64, _>("byte_size")?).unwrap_or(0))
        };
        all.insert(row.try_get("storage_key")?, reference);
    }
    let avatars: Vec<String> = sqlx::query_scalar(
        "SELECT avatar_object_key FROM penfii.users WHERE avatar_object_key IS NOT NULL",
    )
    .fetch_all(pool)
    .await?;
    all.extend(avatars.into_iter().map(|key| (key, Reference::Avatar)));
    Ok(all)
}

/// Keeps the result for `admin-cli doctor`: the one thing a comparison writes.
pub async fn record(pool: &PgPool, report: &Report) -> Result<(), CoreError> {
    let c = &report.counts;
    // A wrong size is damage like a missing object.
    let missing = c.missing_files + c.missing_avatars + c.size_mismatches;
    sqlx::query(
        "INSERT INTO penfii.operator_records (kind, ok, finished_at, last_ok_at, detail)
         VALUES ('files_verify', $1, now(), CASE WHEN $1 THEN now() END, $2)
         ON CONFLICT (kind) DO UPDATE SET ok = excluded.ok, finished_at = excluded.finished_at,
           last_ok_at = coalesce(excluded.last_ok_at, operator_records.last_ok_at), detail = excluded.detail",
    )
    .bind(!report.damaged())
    .bind(json!({"orphans": c.orphans, "missing": missing}))
    .execute(pool)
    .await?;
    Ok(())
}

/// Where an object without a row came from, by the shape of its key.
fn orphan_kind<'a>(counts: &'a mut Counts, key: &str) -> &'a mut u64 {
    let id = |part: &str| Uuid::parse_str(part).is_ok();
    match key.split('/').collect::<Vec<_>>().as_slice() {
        ["workspaces", ws, "files", file, "uploads", attempt]
            if id(ws) && id(file) && id(attempt) =>
        {
            &mut counts.orphan_uploads
        }
        ["workspaces", ws, "files", file, generation]
            if id(ws)
                && id(file)
                && generation
                    .strip_prefix('g')
                    .is_some_and(|n| n.parse::<i64>().is_ok()) =>
        {
            &mut counts.orphan_legacy
        }
        ["users", user, "avatars", _] if id(user) => &mut counts.orphan_avatars,
        _ => &mut counts.orphan_other,
    }
}

fn failed(error: impl std::fmt::Debug) -> CoreError {
    CoreError::Internal(format!("object storage: {error:?}"))
}

pub async fn verify(
    pool: &PgPool,
    store: &ObjectStore,
    grace: Duration,
) -> Result<Report, CoreError> {
    verify_with(pool, store, grace, async {}).await
}

/// [`verify`] with something to do between the listing and the second reading of the references (tests of what
/// happens while it runs).
pub async fn verify_with(
    pool: &PgPool,
    store: &ObjectStore,
    grace: Duration,
    after_listing: impl Future<Output = ()>,
) -> Result<Report, CoreError> {
    let before = references(pool).await?;
    let listed: HashMap<String, Listed> = store
        .list()
        .await
        .map_err(failed)?
        .into_iter()
        .map(|object| (object.key.clone(), object))
        .collect();
    after_listing.await;
    let after = references(pool).await?;
    let taken_at = Utc::now();
    let cutoff = taken_at - chrono::Duration::from_std(grace).unwrap_or(chrono::Duration::MAX);
    let mut counts = Counts::default();
    let mut entries = Vec::new();

    for (key, object) in &listed {
        counts.objects += 1;
        counts.object_bytes += object.bytes;
        let class = match after.get(key) {
            None if before.contains_key(key) => continue,
            None if object.modified > cutoff => {
                counts.skipped_young += 1;
                continue;
            }
            None => {
                counts.orphans += 1;
                counts.orphan_bytes += object.bytes;
                *orphan_kind(&mut counts, key) += 1;
                Class::Orphan
            }
            Some(Reference::Retired(deletion)) => {
                counts.retired += 1;
                counts.retired_bytes += object.bytes;
                match deletion {
                    Deletion::Pending => counts.delete_pending += 1,
                    Deletion::Dead => counts.delete_dead += 1,
                    Deletion::Done => counts.delete_done += 1,
                }
                Class::RetiredPresent
            }
            Some(Reference::File(size))
                if matches!(before.get(key), Some(Reference::File(_))) && *size != object.bytes =>
            {
                counts.size_mismatches += 1;
                Class::SizeMismatch
            }
            Some(_) => continue,
        };
        entries.push(Entry {
            class,
            key: key.clone(),
            bytes: Some(object.bytes),
            modified: Some(object.modified),
        });
    }

    for (key, reference) in &after {
        let expected = match reference {
            Reference::File(size) => Some(*size),
            Reference::Avatar => None,
            Reference::Uploading | Reference::Retired(_) => continue,
        };
        counts.referenced += 1;
        let live_before = matches!(
            before.get(key),
            Some(Reference::File(_) | Reference::Avatar)
        );
        // Asked for by name as well: an object written during the listing need not be in it.
        if !live_before || listed.contains_key(key) {
            continue;
        }
        match store.size(key).await {
            Ok(_) => continue,
            Err(StoreError::Missing(_)) => {}
            Err(error) => return Err(failed(error)),
        }
        if expected.is_some() {
            counts.missing_files += 1;
        } else {
            counts.missing_avatars += 1;
        }
        entries.push(Entry {
            class: Class::Missing,
            key: key.clone(),
            bytes: expected,
            modified: None,
        });
    }
    entries.sort_by(|a, b| (a.class.word(), &a.key).cmp(&(b.class.word(), &b.key)));
    Ok(Report {
        taken_at,
        grace,
        counts,
        entries,
    })
}
