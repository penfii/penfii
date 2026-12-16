//! PFI-119 part B, controlled clock: which instants a schedule names between two given instants. Nothing here reads the
//! real clock or waits; `occurrences` is the function `run_due` calls with `evaluated_until` and `now()`. The runs on a
//! real stack with real elapsed time are kept apart (`coord/reports/fu-server-integrity.md`, STEP B).

use chrono::{DateTime, Utc};
use penfii_core::automation::definition::Definition;
use penfii_core::automation::schedule::occurrences;
use serde_json::json;
use sqlx::PgPool;

fn at(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text)
        .unwrap()
        .with_timezone(&Utc)
}

fn rule(zone: &str, every: serde_json::Value, time: &str) -> Definition {
    serde_json::from_value(json!({
        "schema": 1,
        "trigger": {"kind": "SCHEDULE", "every": every, "time": time, "missed": "RUN_ONCE"},
        "branches": [],
        "scope": {"projectIds": [], "channelIds": []},
        "settings": {"timeZone": zone}
    }))
    .unwrap()
}

async fn instants(
    pool: &PgPool,
    definition: &Definition,
    from: &str,
    to: &str,
) -> Vec<(String, String)> {
    occurrences(pool, definition, at(from), at(to))
        .await
        .unwrap()
        .into_iter()
        .map(|(local, instant)| (local.to_string(), instant.to_rfc3339()))
        .collect()
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(a, b)| ((*a).to_string(), (*b).to_string()))
        .collect()
}

/// A weekly rule names its Mondays in the rule's zone, and the interval is open at `from` and closed at `to`.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_weekly_rule_names_its_mondays_and_the_window_is_open_at_the_start_and_closed_at_the_end(
    pool: PgPool,
) {
    let seoul = rule(
        "Asia/Seoul",
        json!({"kind": "WEEKLY", "days": [1]}),
        "09:00",
    );
    // 09:00 in Seoul is 00:00 UTC: both Mondays, the second exactly at `to`.
    assert_eq!(
        instants(
            &pool,
            &seoul,
            "2026-12-12T00:00:00Z",
            "2026-12-21T00:00:00Z"
        )
        .await,
        pairs(&[
            ("2026-12-14", "2026-12-14T00:00:00+00:00"),
            ("2026-12-21", "2026-12-21T00:00:00+00:00"),
        ])
    );
    // `from` equal to an occurrence excludes it (it was evaluated already).
    assert_eq!(
        instants(
            &pool,
            &seoul,
            "2026-12-14T00:00:00Z",
            "2026-12-21T00:00:00Z"
        )
        .await,
        pairs(&[("2026-12-21", "2026-12-21T00:00:00+00:00")])
    );
    // Monday 00:30 in Seoul is still Sunday in UTC: the instant is Sunday's, the local date is Monday's.
    let early = rule(
        "Asia/Seoul",
        json!({"kind": "WEEKLY", "days": [1]}),
        "00:30",
    );
    assert_eq!(
        instants(
            &pool,
            &early,
            "2026-12-13T00:00:00Z",
            "2026-12-14T00:00:00Z"
        )
        .await,
        pairs(&[("2026-12-14", "2026-12-13T15:30:00+00:00")])
    );
    // Sunday (7) and Monday (1) of the same week in one rule, oldest first.
    let both = rule(
        "Asia/Seoul",
        json!({"kind": "WEEKLY", "days": [7, 1]}),
        "09:00",
    );
    assert_eq!(
        instants(&pool, &both, "2026-12-12T00:00:00Z", "2026-12-15T00:00:00Z").await,
        pairs(&[
            ("2026-12-13", "2026-12-13T00:00:00+00:00"),
            ("2026-12-14", "2026-12-14T00:00:00+00:00"),
        ])
    );
}

/// A monthly rule is limited to days 1..28 so every month has its day; February and the change to summer time in the
/// same quarter are read in the rule's zone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_monthly_rule_on_the_28th_fires_in_every_month_including_february_and_across_the_clock_change(
    pool: PgPool,
) {
    let london = rule(
        "Europe/London",
        json!({"kind": "MONTHLY", "day": 28}),
        "09:00",
    );
    assert_eq!(
        instants(
            &pool,
            &london,
            "2027-01-01T00:00:00Z",
            "2027-04-01T00:00:00Z"
        )
        .await,
        pairs(&[
            ("2027-01-28", "2027-01-28T09:00:00+00:00"),
            ("2027-02-28", "2027-02-28T09:00:00+00:00"),
            // The clock changed on the night of 28 March 2027: 09:00 is summer time, 08:00 UTC.
            ("2027-03-28", "2027-03-28T08:00:00+00:00"),
        ])
    );
    // A leap February has a 29th, and the rule still names only the 28th.
    assert_eq!(
        instants(
            &pool,
            &london,
            "2028-02-01T00:00:00Z",
            "2028-03-01T00:00:00Z"
        )
        .await,
        pairs(&[("2028-02-28", "2028-02-28T09:00:00+00:00")])
    );
    // The 28th at the last minute of the day, from the Pacific side of the date line.
    let kiritimati = rule(
        "Pacific/Kiritimati",
        json!({"kind": "MONTHLY", "day": 28}),
        "23:59",
    );
    assert_eq!(
        instants(
            &pool,
            &kiritimati,
            "2027-02-01T00:00:00Z",
            "2027-03-01T00:00:00Z"
        )
        .await,
        pairs(&[("2027-02-28", "2027-02-28T09:59:00+00:00")])
    );
}

/// A local time that does not exist (the hour skipped when the clocks go forward) fires once, at the first valid instant
/// after the gap; a local time that exists twice (the hour repeated when they go back) fires once. Both in a northern and
/// a southern zone.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_daily_rule_fires_once_through_a_clock_gap_and_once_through_a_repeated_hour(
    pool: PgPool,
) {
    let new_york = rule("America/New_York", json!({"kind": "DAILY"}), "02:30");
    // 14 March 2027: 02:30 does not exist; 03:30 summer time is 07:30 UTC.
    assert_eq!(
        instants(
            &pool,
            &new_york,
            "2027-03-13T12:00:00Z",
            "2027-03-15T12:00:00Z"
        )
        .await,
        pairs(&[
            ("2027-03-14", "2027-03-14T07:30:00+00:00"),
            ("2027-03-15", "2027-03-15T06:30:00+00:00"),
        ])
    );
    // 7 November 2027: 01:30 exists twice (05:30 UTC and 06:30 UTC): one occurrence.
    let repeated = rule("America/New_York", json!({"kind": "DAILY"}), "01:30");
    let got = instants(
        &pool,
        &repeated,
        "2027-11-06T12:00:00Z",
        "2027-11-08T12:00:00Z",
    )
    .await;
    println!("CLOCK repeated hour: {got:?}");
    let on_the_day: Vec<_> = got
        .iter()
        .filter(|(local, _)| local == "2027-11-07")
        .collect();
    assert_eq!(on_the_day.len(), 1, "{got:?}");
    assert!(
        ["2027-11-07T05:30:00+00:00", "2027-11-07T06:30:00+00:00"]
            .contains(&on_the_day[0].1.as_str()),
        "{got:?}"
    );
    assert_eq!(got.len(), 2, "{got:?}");
    // Southern hemisphere: Sydney starts summer time on 3 October 2027 at 02:00, so 02:30 that day does not exist and
    // becomes 03:30 (16:30 UTC the day before); the next day's 02:30 is summer time (15:30 UTC). The 2nd, 02:30 winter
    // time, was before `from`.
    let sydney = rule("Australia/Sydney", json!({"kind": "DAILY"}), "02:30");
    assert_eq!(
        instants(
            &pool,
            &sydney,
            "2027-10-02T00:00:00Z",
            "2027-10-04T00:00:00Z"
        )
        .await,
        pairs(&[
            ("2027-10-03", "2027-10-02T16:30:00+00:00"),
            ("2027-10-04", "2027-10-03T15:30:00+00:00"),
        ])
    );
    // And it ends on 4 April 2027 at 03:00: 02:30 exists twice that night, once as an occurrence.
    let ends = instants(
        &pool,
        &sydney,
        "2027-04-03T00:00:00Z",
        "2027-04-05T12:00:00Z",
    )
    .await;
    println!("CLOCK sydney end: {ends:?}");
    assert_eq!(
        ends.iter()
            .filter(|(local, _)| local == "2027-04-04")
            .count(),
        1,
        "{ends:?}"
    );
}

/// Hour slots are counted from the epoch from the minute of `time`, so they do not move with the rule's zone or the
/// season: an `HOURLY 3` rule at minute 05 names the same UTC instants before and after a clock change.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn an_hourly_rule_keeps_its_slots_across_a_clock_change(pool: PgPool) {
    let hourly = rule(
        "America/New_York",
        json!({"kind": "HOURLY", "n": 3}),
        "00:05",
    );
    let got = instants(
        &pool,
        &hourly,
        "2027-03-14T04:00:00Z",
        "2027-03-14T14:00:00Z",
    )
    .await;
    println!("CLOCK hourly: {got:?}");
    let slots: Vec<_> = got.iter().map(|(_, instant)| instant.as_str()).collect();
    assert_eq!(
        slots,
        [
            "2027-03-14T06:05:00+00:00",
            "2027-03-14T09:05:00+00:00",
            "2027-03-14T12:05:00+00:00",
        ]
    );
    // Hour slots are the same at every pass: a window cut anywhere names each slot once.
    let first = instants(
        &pool,
        &hourly,
        "2027-03-14T04:00:00Z",
        "2027-03-14T09:05:00Z",
    )
    .await;
    let second = instants(
        &pool,
        &hourly,
        "2027-03-14T09:05:00Z",
        "2027-03-14T14:00:00Z",
    )
    .await;
    assert_eq!(first.len() + second.len(), got.len());
}
