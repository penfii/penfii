//! The server started as a deployment starts it: what stops it before it listens, and the order it comes up and goes
//! down in.

use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::MetadataExt;
use std::process::{Child, Command, Stdio};

use sqlx::PgPool;

fn database_url(pool: &PgPool) -> String {
    let options = pool.connect_options();
    let database = options.get_database().expect("a test database");
    let base = std::env::var("DATABASE_URL").expect("DATABASE_URL");
    let (server, _) = base.rsplit_once('/').expect("a database in DATABASE_URL");
    format!("{server}/{database}")
}

fn start(database_url: &str, environment: &[(&str, &str)]) -> Child {
    Command::new(env!("CARGO_BIN_EXE_core-api"))
        .env_clear()
        .env("DATABASE_URL", database_url)
        .env("PENFII_BIND", "127.0.0.1:0")
        .envs(environment.iter().copied())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("core-api starts")
}

/// What it said on stderr, for a start that is refused.
fn refused(database_url: &str, environment: &[(&str, &str)]) -> String {
    let output = start(database_url, environment)
        .wait_with_output()
        .expect("core-api ends");
    assert!(!output.status.success());
    String::from_utf8(output.stderr).unwrap()
}

#[sqlx::test(migrations = false)]
async fn it_refuses_a_wrong_setting_before_the_database_and_an_unmigrated_database(pool: PgPool) {
    // No server listens there: the setting is refused first.
    let error = refused(
        "postgres://nobody@127.0.0.1:1/none",
        &[("PENFII_TRASH_RETENTION_DAYS", "thirty")],
    );
    assert!(error.contains("PENFII_TRASH_RETENTION_DAYS"), "{error}");
    let error = refused(&database_url(&pool), &[]);
    assert!(error.contains("no migration history"), "{error}");
}

/// Waits for the process to handle SIGTERM: it says that it listens a moment before it does, and a signal that arrives
/// in between would end it on the spot.
fn wait_until_sigterm_is_caught(child: &Child) {
    const SIGTERM: u32 = 15;
    let path = format!("/proc/{}/status", child.id());
    loop {
        let status = std::fs::read_to_string(&path).expect("core-api is there");
        let field = |name: &str| {
            let line = status.lines().find_map(|line| line.strip_prefix(name));
            line.unwrap_or_else(|| panic!("core-api ended: {status}"))
                .trim()
        };
        let caught = u64::from_str_radix(field("SigCgt:"), 16).expect("a signal mask");
        if caught & (1 << (SIGTERM - 1)) != 0 {
            return;
        }
        assert!(!field("State:").starts_with('Z'), "core-api ended");
        std::thread::yield_now();
    }
}

fn assert_in_order(said: &str, errors: &str, steps: &[&str]) {
    let mut rest = said;
    for step in steps {
        let at = rest.find(step);
        let at = at.unwrap_or_else(|| panic!("{step:?} is missing or early in:\n{said}{errors}"));
        rest = &rest[at + step.len()..];
    }
}

#[cfg(target_os = "linux")]
#[sqlx::test(migrations = false)]
async fn it_comes_up_in_order_and_on_sigterm_goes_down_in_order(pool: PgPool) {
    penfii_core::apply_migrations(&pool).await.unwrap();
    let mut child = start(
        &database_url(&pool),
        &[("PENFII_DEV_SEED", "1"), ("PENFII_OPS_BIND", "127.0.0.1:0")],
    );
    let mut said = String::new();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    for line in lines.by_ref() {
        let line = line.unwrap();
        let listening = line.starts_with("penfii core-api listening on");
        said.push_str(&line);
        said.push('\n');
        if listening {
            break;
        }
    }
    // The kernel gives the files of a process that must not be dumped to root (as root there is nothing to see).
    let environment = std::fs::metadata(format!("/proc/{}/environ", child.id())).unwrap();
    wait_until_sigterm_is_caught(&child);
    let signalled = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .expect("kill runs");
    assert!(signalled.success());
    for line in lines {
        said.push_str(&line.unwrap());
        said.push('\n');
    }
    let status = child.wait().unwrap();
    let mut errors = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut errors)
        .unwrap();
    assert!(status.success(), "{status}:\n{said}{errors}");
    assert_eq!(environment.uid(), 0, "its memory could be dumped");

    assert_in_order(
        &said,
        &errors,
        &[
            "penfii dev directory seed applied",
            "PENFII_OPENSEARCH_URL is not set",
            "PENFII_SMTP_HOST is not set",
            "PENFII_VAPID_PRIVATE_KEY is not set",
            "penfii operator listener on 127.0.0.1:0",
            "penfii core-api listening on 127.0.0.1:0",
            "shutting down: stopping HTTP",
            "shutting down: stopping background workers",
            "shutting down: closing the database pool",
        ],
    );
}
