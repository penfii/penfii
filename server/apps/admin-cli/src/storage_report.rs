//! `admin-cli storage-report`: what the database and the files take (PFI-266). Reads only.

use penfii_core::files::server_storage;
use serde_json::Value;
use sqlx::PgPool;

pub fn text(report: &Value) -> String {
    let number = |value: &Value| value.as_i64().unwrap_or(0);
    let word = |value: &Value| value.as_str().unwrap_or("").to_string();
    let rows = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let mut out = format!(
        "database: {} bytes\nlargest tables:\n",
        number(&report["databaseBytes"])
    );
    for table in rows(&report["largestTables"]) {
        out += &format!(
            "  {:>14}  {}\n",
            number(&table["bytes"]),
            word(&table["table"])
        );
    }
    out += "files by workspace and state (bytes, files):\n";
    for row in rows(&report["files"]) {
        out += &format!(
            "  {:>14} {:>8}  {:<10} {} ({})\n",
            number(&row["bytes"]),
            number(&row["count"]),
            word(&row["state"]),
            word(&row["workspace"]),
            word(&row["workspaceId"]),
        );
    }
    out += &format!(
        "waiting to be deleted from storage: {} bytes in {} files\n",
        number(&report["deletionPending"]["bytes"]),
        number(&report["deletionPending"]["count"]),
    );
    out += &format!(
        "profile photos: {}\n{}\n",
        number(&report["avatars"]["count"]),
        word(&report["note"])
    );
    out
}

pub async fn run(pool: &PgPool, as_json: bool) -> Result<(), penfii_core::CoreError> {
    let report = server_storage(pool).await?;
    if as_json {
        println!("{report}");
    } else {
        print!("{}", text(&report));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::text;
    use serde_json::json;

    #[test]
    fn the_text_has_every_number_of_the_report_and_says_what_it_does_not_measure() {
        let text = text(&json!({
            "databaseBytes": 901,
            "largestTables": [{"table": "penfii.messages", "bytes": 802}],
            "files": [{"workspaceId": "w1", "workspace": "Dev", "state": "AVAILABLE", "count": 3, "bytes": 703}],
            "deletionPending": {"count": 4, "bytes": 604},
            "avatars": {"count": 5},
            "note": "disks are not measured",
        }));
        for part in [
            "database: 901 bytes",
            "802  penfii.messages",
            "703        3  AVAILABLE  Dev (w1)",
            "604 bytes in 4 files",
            "profile photos: 5",
            "disks are not measured",
        ] {
            assert!(text.contains(part), "{part} in\n{text}");
        }
    }
}
