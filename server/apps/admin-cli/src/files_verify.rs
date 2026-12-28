//! `admin-cli files-verify`: the text, list file and exit status around [`penfii_core::files::verify`].

use std::io::Write as _;
use std::time::Duration;

use penfii_core::files::ObjectStore;
use penfii_core::files::verify::{Report, record, verify};
use sqlx::PgPool;

/// 0 they agree, 3 only objects that nothing needs, 4 bytes are absent or wrong.
fn exit_code(report: &Report) -> i32 {
    if report.damaged() {
        4
    } else if report.leftovers() {
        3
    } else {
        0
    }
}

fn summary(report: &Report) -> String {
    let c = &report.counts;
    let result = match exit_code(report) {
        4 => "objects are missing or have the wrong size",
        3 => "there are objects that nothing needs; nothing was deleted",
        _ => "PostgreSQL and the object store agree",
    };
    format!(
        "objects          {} ({} bytes)\n\
         referenced       {}\n\
         missing          {} (files {}, profile photos {})\n\
         wrong size       {}\n\
         orphans          {} ({} bytes; upload {}, legacy {}, avatar {}, other {})\n\
         deleted, present {} ({} bytes; deletion pending {}, dead {}, done {})\n\
         younger than {}h  {} (not judged)\n\
         Result: {result}   exit {}",
        c.objects,
        c.object_bytes,
        c.referenced,
        c.missing_files + c.missing_avatars,
        c.missing_files,
        c.missing_avatars,
        c.size_mismatches,
        c.orphans,
        c.orphan_bytes,
        c.orphan_uploads,
        c.orphan_legacy,
        c.orphan_avatars,
        c.orphan_other,
        c.retired,
        c.retired_bytes,
        c.delete_pending,
        c.delete_dead,
        c.delete_done,
        report.grace.as_secs() / 3600,
        c.skipped_young,
        exit_code(report),
    )
}

/// One line for each object that is not as it should be: class, key, bytes, last change.
fn tsv(report: &Report) -> String {
    let mut out = String::from("class\tkey\tbytes\tlastModified\n");
    for entry in &report.entries {
        let bytes = entry.bytes.map(|n| n.to_string()).unwrap_or_default();
        let modified = entry
            .modified
            .map(|at| at.format("%Y-%m-%dT%H:%M:%SZ").to_string())
            .unwrap_or_default();
        // A key of another program could hold a tab or a line break.
        let key: String = entry
            .key
            .chars()
            .map(|c| if c.is_control() { '?' } else { c })
            .collect();
        out.push_str(&format!(
            "{}\t{key}\t{bytes}\t{modified}\n",
            entry.class.word()
        ));
    }
    out
}

fn write_private(path: &str, text: &str) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(text.as_bytes())
}

/// Returns the exit status; an error means the comparison did not finish.
pub async fn run(
    pool: &PgPool,
    store: &ObjectStore,
    grace_hours: u64,
    json: bool,
    list: Option<&str>,
) -> Result<i32, String> {
    let report = verify(pool, store, Duration::from_secs(grace_hours * 3600))
        .await
        .map_err(|error| format!("{error:?}"))?;
    // A comparison that is done stays done when its record cannot be written (an older database has no table).
    if let Err(error) = record(pool, &report).await {
        eprintln!("note: the result was not recorded for `doctor`: {error:?}");
    }
    let text = if json {
        report.json().to_string()
    } else {
        summary(&report)
    };
    match list {
        // The list takes standard output, so the summary goes to standard error.
        Some("-") => {
            print!("{}", tsv(&report));
            eprintln!("{text}");
        }
        Some(path) => {
            write_private(path, &tsv(&report)).map_err(|error| format!("{path}: {error}"))?;
            println!("{text}");
        }
        None => println!("{text}"),
    }
    Ok(exit_code(&report))
}
