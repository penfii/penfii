//! `admin-cli files-verify` as a command (PFI-233): its exit status and the list it writes, run as an operator runs
//! it, against a database of its own and a stand-in for the object store that only lists.

use std::io::{BufRead as _, BufReader, Write as _};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

use sqlx::PgPool;
use uuid::Uuid;

const HEADER: &str = "class\tkey\tbytes\tlastModified\n";
/// Far older than any grace period.
const OLD: &str = "2020-01-01T00:00:00";

/// What the bucket holds, as key and size, and whether its listing breaks off after the first page.
#[derive(Default)]
struct Bucket {
    objects: Vec<(String, u64)>,
    breaks: bool,
    requests: usize,
}

/// Answers `ListObjectsV2`, and the question whether one object is there.
fn object_store(bucket: Arc<Mutex<Bucket>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let mut header = String::new();
            while reader.read_line(&mut header).unwrap() > 2 {
                header.clear();
            }
            if let Some(path) = request.strip_prefix("HEAD /bucket/") {
                let path = path.split(' ').next().unwrap();
                let bucket = bucket.lock().unwrap();
                let size = bucket.objects.iter().find(|(key, _)| key == path);
                let answer = match size {
                    Some((_, size)) => format!(
                        "200 OK\r\ncontent-length: {size}\r\n\
                         last-modified: Wed, 01 Jan 2020 00:00:00 GMT\r\netag: \"e\""
                    ),
                    None => "404 Not Found\r\ncontent-length: 0".to_string(),
                };
                write!(stream, "HTTP/1.1 {answer}\r\nconnection: close\r\n\r\n").unwrap();
                continue;
            }
            let (status, body) = {
                let mut bucket = bucket.lock().unwrap();
                bucket.requests += 1;
                assert!(request.contains("list-type=2"), "{request}");
                if bucket.breaks && request.contains("continuation-token=") {
                    // Refused, not failing: the client does not send it again.
                    ("403 Forbidden", String::new())
                } else {
                    let mut body = String::from("<ListBucketResult>");
                    for (key, size) in &bucket.objects {
                        body += &format!(
                            "<Contents><Key>{key}</Key><Size>{size}</Size>\
                             <LastModified>{OLD}.000Z</LastModified><ETag>\"e\"</ETag></Contents>"
                        );
                    }
                    if bucket.breaks {
                        body += "<NextContinuationToken>more</NextContinuationToken>";
                    }
                    ("200 OK", body + "</ListBucketResult>")
                }
            };
            write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-type: application/xml\r\ncontent-length: {}\r\n\
                 connection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    address
}

struct World {
    database_url: String,
    endpoint: String,
    bucket: Arc<Mutex<Bucket>>,
    key: String,
}

fn admin(command: &mut Command) -> Output {
    command.output().unwrap()
}

fn cli() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_admin-cli"));
    command.env_clear();
    command
}

fn ok(output: Output) {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// A migrated installation with one file of three bytes, and a bucket that holds it.
async fn world(pool: &PgPool) -> World {
    let name: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(pool)
        .await
        .unwrap();
    let url = std::env::var("DATABASE_URL").unwrap();
    let (address, query) = url.split_once('?').unwrap_or((&url, ""));
    let (server, _) = address.rsplit_once('/').unwrap();
    let database_url = format!("{server}/{name}?{query}");
    ok(admin(
        cli()
            .arg("migrate")
            .env("PENFII_MIGRATION_DATABASE_URL", &database_url),
    ));
    ok(admin(
        cli()
            .args([
                "bootstrap",
                "--email",
                "owner@penfii.test",
                "--password",
                "violet-otter-counts-seven-lanterns",
                "--display-name",
                "Owner",
                "--workspace-name",
                "Team",
                "--time-zone",
                "UTC",
            ])
            .env("DATABASE_URL", &database_url),
    ));
    let file = Uuid::new_v4();
    let key = format!("files/{file}");
    sqlx::query(
        "INSERT INTO penfii.files (id, workspace_id, storage_key, filename, byte_size, state, created_by)
         SELECT $1, w.id, $2, 'a.txt', 3, 'AVAILABLE', u.id FROM penfii.workspaces w, penfii.users u LIMIT 1",
    )
    .bind(file)
    .bind(&key)
    .execute(pool)
    .await
    .unwrap();
    let bucket = Arc::new(Mutex::new(Bucket {
        objects: vec![(key.clone(), 3)],
        ..Bucket::default()
    }));
    World {
        database_url,
        endpoint: object_store(bucket.clone()),
        bucket,
        key,
    }
}

impl World {
    fn holds(&self, objects: &[(&str, u64)]) {
        self.bucket.lock().unwrap().objects = objects
            .iter()
            .map(|(key, size)| (key.to_string(), *size))
            .collect();
    }

    fn verify(&self, arguments: &[&str]) -> (Option<i32>, String, String) {
        let output = admin(
            cli()
                .arg("files-verify")
                .args(arguments)
                .env("DATABASE_URL", &self.database_url)
                .env("PENFII_S3_ENDPOINT", &self.endpoint)
                .env("PENFII_S3_BUCKET", "bucket")
                .env("PENFII_S3_ACCESS_KEY", "key")
                .env("PENFII_S3_SECRET_KEY", "secret"),
        );
        (
            output.status.code(),
            String::from_utf8(output.stdout).unwrap(),
            String::from_utf8(output.stderr).unwrap(),
        )
    }
}

fn list_path(name: &str) -> PathBuf {
    let path = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("files-verify-{name}-{}.tsv", Uuid::new_v4()));
    let _ = std::fs::remove_file(&path);
    path
}

#[sqlx::test(migrations = false)]
async fn files_verify_exits_with_what_it_found(pool: PgPool) {
    let world = world(&pool).await;
    let key = world.key.clone();
    let cases: [(&[(&str, u64)], i32); 4] = [
        (&[(&key, 3)], 0),
        (&[(&key, 3), ("stray", 5)], 3),
        (&[(&key, 2)], 4),
        // Damage says more than leftovers.
        (&[("stray", 5)], 4),
    ];
    for (objects, expected) in cases {
        world.holds(objects);
        let (code, out, errors) = world.verify(&[]);
        assert_eq!(code, Some(expected), "{objects:?}: {out}{errors}");
        assert!(out.contains(&format!("exit {expected}")), "{out}");
    }

    // A listing that breaks off is no answer: not the shorter list, and no list file.
    world.holds(&[(&key, 3)]);
    let before = {
        let mut bucket = world.bucket.lock().unwrap();
        bucket.breaks = true;
        bucket.requests
    };
    let path = list_path("broken");
    let (code, out, errors) = world.verify(&["--list", path.to_str().unwrap()]);
    assert_eq!(code, Some(1), "{out}{errors}");
    assert!(errors.starts_with("files-verify: "), "{errors}");
    assert!(out.is_empty(), "{out}");
    assert!(!path.exists());
    assert_eq!(world.bucket.lock().unwrap().requests - before, 2);
}

#[sqlx::test(migrations = false)]
async fn files_verify_writes_its_list_for_the_operator_only(pool: PgPool) {
    let world = world(&pool).await;
    world.holds(&[("stray", 5)]);
    let list = format!(
        "{HEADER}missing\t{}\t3\t\norphan\tstray\t5\t{OLD}Z\n",
        world.key
    );
    let path = list_path("kept");
    // A file that was there, longer and open to others, is replaced and closed to them.
    std::fs::write(&path, "x".repeat(4096)).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    let (code, out, errors) = world.verify(&["--list", path.to_str().unwrap()]);
    assert_eq!(code, Some(4), "{out}{errors}");
    assert!(out.contains("Result: "), "{out}");
    let written = std::fs::read_to_string(&path).unwrap();
    assert_eq!(sorted(&written), sorted(&list));
    assert!(written.starts_with(HEADER), "{written}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    std::fs::remove_file(&path).unwrap();

    // `-`: the list alone on standard output, the summary on standard error.
    let (code, out, errors) = world.verify(&["--list", "-"]);
    assert_eq!(code, Some(4), "{out}{errors}");
    assert_eq!(sorted(&out), sorted(&list));
    assert!(out.starts_with(HEADER), "{out}");
    assert!(errors.contains("Result: "), "{errors}");
}

/// The entries of a list come in no set order.
fn sorted(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split_inclusive('\n').collect();
    lines.sort_unstable();
    lines
}
