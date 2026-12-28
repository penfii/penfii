//! `admin-cli doctor`: reads the settings, runs `penfii_core::doctor` and prints the report.

use std::time::Duration;

use penfii_core::config::{self, process_env};
use penfii_core::doctor::{self, Report, Status, Targets};
use serde_json::Value;

/// Exit status: 0 nothing to do, 3 warnings, 4 failures.
fn exit_status(report: &Report) -> i32 {
    match report.status() {
        Status::Fail => 4,
        Status::Warn => 3,
        Status::Ok | Status::Skip => 0,
    }
}

fn targets(limit: Duration) -> Result<Targets, &'static str> {
    let lookup = &process_env;
    let get = |name: &str| config::get(lookup, name);
    let url = get("DATABASE_URL").ok_or("DATABASE_URL is required")?;
    // The value holds the password, so the message never repeats it.
    let database = url
        .parse()
        .map_err(|_| "DATABASE_URL is not a PostgreSQL connection string")?;
    let search = penfii_core::search::client::OsConfig::from_env()
        .and_then(|config| {
            config
                .map(penfii_core::search::client::OsClient::new)
                .transpose()
        })
        .map_err(|_| ());
    let backup_max_age_hours = match get("PENFII_BACKUP_MAX_AGE_HOURS") {
        None => 48,
        Some(hours) => hours
            .parse()
            .ok()
            .filter(|hours| *hours > 0)
            .ok_or("PENFII_BACKUP_MAX_AGE_HOURS must be a whole number of hours")?,
    };
    Ok(Targets {
        backup_max_age_hours,
        database,
        objects: penfii_core::files::ObjectStore::from_env().map_err(|_| ()),
        search,
        mail: penfii_core::mail::SmtpConfig::from_env().map_err(|_| ()),
        ops_url: get("PENFII_OPS_URL"),
        public_url: get("PENFII_PUBLIC_URL"),
        webhook_kek_set: get("PENFII_WEBHOOK_KEK_SET").is_some(),
        mfa_key_set: get("PENFII_MFA_ENCRYPTION_KEY_SET").is_some(),
        push_configured: get("PENFII_VAPID_PRIVATE_KEY_SET").is_some(),
        limit,
    })
}

pub async fn run(json: bool, limit: Duration) -> ! {
    let targets = targets(limit).unwrap_or_else(|message| crate::fail(message));
    let report = doctor::run(&targets).await;
    if json {
        println!("{}", report.json());
    } else {
        print!("{}", text(&report));
    }
    std::process::exit(exit_status(&report));
}

const WIDTH: usize = 100;
const INDENT: &str = "      ";

/// `61G`, `512M`, `3K`: the text output is for a person, the JSON has the exact number.
fn short_bytes(bytes: u64) -> String {
    for (unit, shift) in [("T", 40), ("G", 30), ("M", 20), ("K", 10)] {
        if bytes >= 1 << shift {
            // Below ten a whole number says too little: 1.1T free of 1.8T must not both read "1T".
            let tenths = (u128::from(bytes) * 10) >> shift;
            return if tenths < 100 && tenths % 10 != 0 {
                format!("{}.{}{unit}", tenths / 10, tenths % 10)
            } else {
                format!("{}{unit}", tenths / 10)
            };
        }
    }
    format!("{bytes}B")
}

fn shown(name: &str, value: &Value) -> Option<String> {
    let text = match value {
        Value::Null => return None,
        Value::String(text) => text.clone(),
        Value::Number(number) if name.ends_with("Bytes") => short_bytes(number.as_u64()?),
        other => other.to_string(),
    };
    Some(format!("{name}={text}"))
}

/// One line per check, `STATUS id summary k=v`, with what does not fit on indented lines, and a `next:` line under a
/// warning or failure. No line is longer than [`WIDTH`] columns.
fn text(report: &Report) -> String {
    let mut out = String::new();
    for check in &report.checks {
        let mut line = format!(
            "{:<6}{:<12}{:<38}",
            check.status.word().to_ascii_uppercase(),
            check.id,
            check.summary
        );
        let mut empty = true;
        let values = check
            .shown
            .iter()
            .filter_map(|name| shown(name, check.values.get(*name)?));
        for value in values {
            // The first value follows the padded summary, when the summary left room for the space between them.
            let space = if empty && line.ends_with(' ') {
                ""
            } else {
                " "
            };
            if line.len() + space.len() + value.len() > WIDTH {
                out.push_str(line.trim_end());
                out.push('\n');
                line = format!("{INDENT}{value}");
            } else {
                line.push_str(space);
                line.push_str(&value);
            }
            empty = false;
        }
        out.push_str(line.trim_end());
        out.push('\n');
        if let Some(next) = check.next_action {
            out.push_str(&format!("{INDENT}next: {next}\n"));
        }
    }
    let count = |status: Status| report.checks.iter().filter(|c| c.status == status).count();
    let plural = |n: usize, word: &str| format!("{n} {word}{}", if n == 1 { "" } else { "s" });
    let mut counts = String::new();
    if count(Status::Fail) > 0 {
        counts.push_str(&format!(", {}", plural(count(Status::Fail), "failure")));
    }
    if count(Status::Warn) > 0 {
        counts.push_str(&format!(", {}", plural(count(Status::Warn), "warning")));
    }
    out.push_str(&format!(
        "\nResult: {}{counts}   exit {}\n",
        report.status().word(),
        exit_status(report)
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use penfii_core::doctor::Check;
    use serde_json::json;

    fn check(status: Status, shown: &'static [&'static str], values: Value) -> Check {
        Check {
            id: "background",
            status,
            summary: "scheduled work is overdue",
            next_action: matches!(status, Status::Warn | Status::Fail)
                .then_some("docker compose logs core-api; restart it if stuck"),
            values: values.as_object().unwrap().clone(),
            shown,
        }
    }

    fn report(checks: Vec<Check>) -> Report {
        Report {
            version: "0.0.0",
            taken_at: Default::default(),
            checks,
        }
    }

    #[test]
    fn a_small_number_of_a_unit_keeps_one_decimal() {
        assert_eq!(short_bytes(1_209_500_000_000), "1.1T");
        assert_eq!(short_bytes(1_979_122_000_000), "1.8T");
        assert_eq!(short_bytes(2 << 30), "2G");
        assert_eq!(short_bytes(65_498_251_264), "61G");
        assert_eq!(short_bytes(1023), "1023B");
    }

    #[test]
    fn values_that_do_not_fit_go_to_indented_lines_of_at_most_100_columns() {
        let report = report(vec![check(
            Status::Warn,
            &[
                "outboxOldestSeconds",
                "remindersOverdue",
                "sprintArchivesOverdue",
                "automationOverdue",
                "availableBytes",
                "absent",
            ],
            json!({
                "outboxOldestSeconds": 123456789, "remindersOverdue": 2, "sprintArchivesOverdue": 3,
                "automationOverdue": null, "availableBytes": 65_498_251_264_u64,
            }),
        )]);
        let text = text(&report);
        assert!(text.lines().all(|line| line.len() <= WIDTH), "{text}");
        assert!(
            text.starts_with("WARN  background  scheduled work is overdue "),
            "{text}"
        );
        assert!(
            text.contains("\n      next: docker compose logs core-api"),
            "{text}"
        );
        for value in [
            "outboxOldestSeconds=123456789",
            "sprintArchivesOverdue=3",
            "availableBytes=61G",
        ] {
            assert!(text.contains(value), "{value} in {text}");
        }
        assert!(
            !text.contains("automationOverdue") && !text.contains("absent"),
            "{text}"
        );
        assert!(
            text.ends_with("\nResult: warn, 1 warning   exit 3\n"),
            "{text}"
        );
    }

    #[test]
    fn the_exit_status_follows_the_worst_check() {
        let of = |statuses: &[Status]| {
            exit_status(&report(
                statuses.iter().map(|s| check(*s, &[], json!({}))).collect(),
            ))
        };
        assert_eq!(of(&[Status::Ok, Status::Skip]), 0);
        assert_eq!(of(&[Status::Ok, Status::Warn]), 3);
        assert_eq!(of(&[Status::Warn, Status::Fail]), 4);
    }
}
