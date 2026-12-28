//! What `admin-cli search-status` prints and how it ends. `docker/scripts/restore-rehearsal.sh` reads these lines,
//! so they are a contract; the command is run as an operator runs it, against a database of its own and the test
//! OpenSearch.

use std::process::{Command, Stdio};

use sqlx::PgPool;
use sqlx::postgres::PgConnectOptions;

const KINDS: [&str; 6] = ["message", "ticket", "space", "file", "view", "doc"];

struct Cli {
    database_url: String,
    search_url: String,
    prefix: String,
}

struct Ran {
    ok: bool,
    out: String,
    err: String,
}

impl Cli {
    /// `None` where search tests are switched off.
    fn new(pool: &PgPool) -> Option<Cli> {
        if std::env::var_os("PENFII_SKIP_SEARCH_TESTS").is_some() {
            return None;
        }
        let options: std::sync::Arc<PgConnectOptions> = pool.connect_options();
        let database = options.get_database().expect("a test database").to_owned();
        let base = std::env::var("DATABASE_URL").expect("DATABASE_URL");
        let (server, _) = base.rsplit_once('/').expect("a database in DATABASE_URL");
        // One prefix per test database, as the integration tests do.
        let tail: String = database
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect::<String>()
            .to_ascii_lowercase();
        let cli = Cli {
            database_url: format!("{server}/{database}"),
            search_url: std::env::var("PENFII_TEST_OPENSEARCH_URL")
                .expect("PENFII_TEST_OPENSEARCH_URL"),
            prefix: format!("cli-{}", &tail[tail.len().saturating_sub(24)..]),
        };
        // As an operator does: the command records the history that the other commands ask for.
        let migrated = cli.run(&["migrate"], "");
        assert!(migrated.ok, "{}", migrated.err);
        Some(cli)
    }

    fn run(&self, args: &[&str], stdin: &str) -> Ran {
        let mut child = Command::new(env!("CARGO_BIN_EXE_admin-cli"))
            .args(args)
            .env_clear()
            .env("DATABASE_URL", &self.database_url)
            .env("PENFII_MIGRATION_DATABASE_URL", &self.database_url)
            .env("PENFII_OPENSEARCH_URL", &self.search_url)
            .env("PENFII_OPENSEARCH_INDEX_PREFIX", &self.prefix)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("admin-cli starts");
        std::io::Write::write_all(&mut child.stdin.take().unwrap(), stdin.as_bytes()).unwrap();
        let output = child.wait_with_output().expect("admin-cli ends");
        Ran {
            ok: output.status.success(),
            out: String::from_utf8(output.stdout).unwrap(),
            err: String::from_utf8(output.stderr).unwrap(),
        }
    }
}

fn lines<'a>(text: &'a str, start: &str) -> Vec<&'a str> {
    text.lines()
        .filter(|line| line.starts_with(start))
        .collect()
}

#[sqlx::test(migrations = false)]
async fn search_status_names_the_prefix_and_every_index_with_its_count(pool: PgPool) {
    let Some(cli) = Cli::new(&pool) else { return };
    let rebuilt = cli.run(&["search-reindex"], "");
    assert!(rebuilt.ok, "{}", rebuilt.err);

    let status = cli.run(&["search-status"], "");
    assert!(status.ok, "{}{}", status.out, status.err);
    assert_eq!(status.err, "");
    let first = status.out.lines().next().unwrap();
    assert!(
        first.starts_with(&format!("prefix={} owner=", cli.prefix)),
        "{first}"
    );
    for kind in KINDS {
        let state = lines(&status.out, &format!("{kind:8} phase="));
        assert_eq!(state.len(), 1, "{}", status.out);
        assert!(
            state[0].starts_with(&format!("{kind:8} phase=READY live={}-", cli.prefix)),
            "{}",
            state[0]
        );
        assert!(state[0].ends_with(" building=- error=-"), "{}", state[0]);
        assert!(
            status
                .out
                .lines()
                .any(|line| line == format!("index count: {kind:8} database=0 index=0")),
            "{}",
            status.out
        );
    }
    assert!(lines(&status.out, "prefix check:").is_empty());
    assert!(lines(&status.out, "pending deliveries:").is_empty());
    assert!(lines(&status.out, "dead deliveries:").is_empty());
}

/// A restored database has ready indices that its OpenSearch does not hold: said, and not an error.
#[sqlx::test(migrations = false)]
async fn search_status_says_that_a_ready_index_is_missing(pool: PgPool) {
    let Some(mut cli) = Cli::new(&pool) else {
        return;
    };
    let rebuilt = cli.run(&["search-reindex"], "");
    assert!(rebuilt.ok, "{}", rebuilt.err);
    cli.prefix.push_str("-gone");

    let status = cli.run(&["search-status"], "");
    assert!(status.ok, "{}{}", status.out, status.err);
    assert_eq!(
        lines(&status.out, "index count:"),
        ["index count: an index is missing (run search-reindex)"]
    );
}

#[sqlx::test(migrations = false)]
async fn search_status_counts_waiting_and_dead_deliveries(pool: PgPool) {
    let Some(cli) = Cli::new(&pool) else { return };
    let made = cli.run(
        &[
            "bootstrap",
            "--email",
            "qa-cli@example.test",
            "--display-name",
            "QA",
            "--workspace-name",
            "qa-cli",
            "--time-zone",
            "Asia/Seoul",
            "--password-stdin",
        ],
        "Qa1-status-of-search",
    );
    assert!(made.ok, "{}", made.err);
    // Only the two receipts below, whatever bootstrap left.
    sqlx::query("DELETE FROM penfii.consumer_receipts")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "WITH event AS (
             INSERT INTO penfii.domain_events (event_id, workspace_id, target_kind, target_id, event_kind, actor_kind, command_id)
             SELECT gen_random_uuid(), id, 'WORKSPACE', id, 'test.event', 'SYSTEM', gen_random_uuid()
             FROM penfii.workspaces
             RETURNING event_id, seq)
         INSERT INTO penfii.consumer_receipts (event_id, consumer, state, seq)
         SELECT event_id, made.consumer, made.state, seq FROM event,
             (VALUES ('search', 'PENDING'), ('inbox', 'DEAD')) AS made(consumer, state)",
    )
    .execute(&pool)
    .await
    .unwrap();

    let status = cli.run(&["search-status"], "");
    assert!(status.ok, "{}{}", status.out, status.err);
    let pending = lines(&status.out, "pending deliveries:");
    assert_eq!(pending.len(), 1, "{}", status.out);
    assert!(
        pending[0].starts_with("pending deliveries: search 1, oldest due for "),
        "{}",
        pending[0]
    );
    assert_eq!(
        lines(&status.out, "dead deliveries:"),
        ["dead deliveries: inbox 1"]
    );
}

/// What cannot be read is named and ends the command with an error: silence would look like "nothing waits".
#[sqlx::test(migrations = false)]
async fn search_status_fails_when_the_index_cannot_be_counted(pool: PgPool) {
    let Some(mut cli) = Cli::new(&pool) else {
        return;
    };
    let rebuilt = cli.run(&["search-reindex"], "");
    assert!(rebuilt.ok, "{}", rebuilt.err);
    // Nothing listens here.
    cli.search_url = "http://127.0.0.1:1".into();

    let status = cli.run(&["search-status"], "");
    assert!(!status.ok, "{}", status.out);
    assert!(
        status.err.contains("index count: could not be read ("),
        "{}",
        status.err
    );
    assert_eq!(lines(&status.out, "prefix check:").len(), 1);
    assert_eq!(lines(&status.out, "message  phase=READY").len(), 1);
}
