#!/usr/bin/env python3
"""Rehearse the v0.5.4 Markdown upgrade on disposable loopback test services."""

import argparse
from contextlib import ExitStack, contextmanager
import hashlib
import http.client
import http.cookiejar
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, HTTPCookieProcessor, ProxyHandler, Request, build_opener

from seed_v054 import SHORT_TEXT, seed


ROOT = Path(__file__).resolve().parents[2]
LEGACY = "5ad0f8596dd0cf41547e8f17e3df370d2fa8d54f"
S3_IMAGE = "pgsty/silo:RELEASE.2026-12-16T00-00-00Z"
TAR_IMAGE = "postgres:17.12-bookworm"

# The key and the legacy body columns are deliberately defined independently of the migrator.
BODIES = {
    "doc_pages": (("id",), "content", "content_schema_version"),
    "doc_versions": (("page_id", "version_no"), "content", "content_schema_version"),
    "doc_templates": (("id",), "content", "content_schema_version"),
    "doc_comments": (("id",), "body", None),
    "tickets": (("id",), "description", "description_schema_version"),
    "ticket_comments": (("id",), "body", "body_schema_version"),
    "messages": (("id",), "body", "body_schema_version"),
    "message_versions": (("message_id", "version"), "body", "body_schema_version"),
}
RELATIONS = (
    "doc_page_targets", "doc_page_files", "doc_version_files", "doc_comment_files",
    "doc_page_participants", "message_mentions", "message_attachments", "message_version_files",
    "ticket_attachments", "files",
)
EFFECTS = ("domain_events", "event_recipients", "inbox_items", "consumer_receipts")
ENVELOPES = {
    "ticket_revisions": ("snapshot", "snapshot_schema_version"),
    "drafts": ("payload", "payload_schema_version"),
    "draft_conflicts": ("payload", "payload_schema_version"),
}
LOSSES = {
    "textColor", "backgroundColor", "underline", "textAlignment", "cellMerge", "previewWidth",
    "nesting-flattened", "unsupported-node",
}
BASE_ENV = {
    key: value for key, value in os.environ.items()
    if not key.startswith(("PENFII_", "PG")) and key != "DATABASE_URL"
}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(*args, env=None, **kwargs):
    return subprocess.run(args, cwd=ROOT, env=BASE_ENV if env is None else env,
                          check=True, **kwargs)


def output(*args, **kwargs):
    return run(*args, stdout=subprocess.PIPE, **kwargs).stdout.decode().strip()


def wait_for(label, check, timeout=60):
    end = time.monotonic() + timeout
    while True:
        if check():
            return
        if time.monotonic() >= end:
            raise RuntimeError(f"Timed out waiting for {label}")
        time.sleep(0.2)


def loopback_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Http:
    def __init__(self, origin):
        self.origin = origin
        self.client = build_opener(
            ProxyHandler({}), NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()),
        )

    def request(self, method, path, body=None, expected=None, raw=False):
        # Write routes of v0.5.4 require (or accept) an Idempotency-Key: a fresh one per call.
        headers = {"X-Penfii-Client": "1", "Origin": self.origin}
        if method in ("POST", "PUT", "PATCH", "DELETE"):
            headers["Idempotency-Key"] = secrets.token_hex(16)
        if isinstance(body, bytes):
            headers["Content-Type"] = "text/plain"
        elif body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        req = Request(self.origin + path, data=body, headers=headers, method=method)
        try:
            response = self.client.open(req, timeout=int(os.environ.get("QA_UPGRADE_HTTP_TIMEOUT", "15")))
        except HTTPError as error:
            response = error
        with response:
            status, data = response.status, response.read()
        if expected is None:
            ok = 200 <= status < 300
        else:
            ok = status == expected
        if not ok:
            path = "/v1/hooks/<secret>" if path.startswith("/v1/hooks/") else path
            try:
                parsed = json.loads(data)
                error = f'{parsed.get("code", "")}: {parsed.get("message", "")}'[:200]
            except (ValueError, AttributeError):
                error = ""
            raise RuntimeError(f"{method} {path} returned HTTP {status} {error}")
        return data if raw else json.loads(data) if data else None


def build(tree, target):
    env = dict(BASE_ENV, SQLX_OFFLINE="true", CARGO_TARGET_DIR=str(target))
    env.setdefault("CARGO_BUILD_JOBS", "8")
    run("cargo", "build", "--locked", "--manifest-path", tree / "server/Cargo.toml",
        "-p", "admin-cli", "-p", "core-api", env=env)
    return target / "debug"


class Rehearsal:
    def __init__(self, args, scratch, cleanup):
        self.scratch = scratch
        self.cleanup = cleanup
        self.name = f"qa-pfi103-{secrets.token_hex(5)}"
        self.db = self.name.replace("-", "_")
        self.owner_role = self.db + "_owner"
        self.app_role = self.db + "_app"
        self.pg_port = args.pg_port
        self.pg_user = args.pg_user
        self.pg_password = os.environ.get("QA_UPGRADE_PG_PASSWORD", "")
        self.pg = dict(BASE_ENV, PGHOST="127.0.0.1", PGPORT=str(self.pg_port),
                       PGUSER=self.pg_user, PGPASSWORD=self.pg_password,
                       PGCONNECT_TIMEOUT="5", PGOPTIONS="-c TimeZone=UTC")
        self.search = Http(f"http://127.0.0.1:{args.search_port}")
        self.origin = f"http://127.0.0.1:{loopback_port()}"
        self.owner_password = secrets.token_hex(24)
        self.runtime_password = secrets.token_hex(24)
        self.password = secrets.token_hex(24)
        self.s3_password = secrets.token_hex(24)
        self.owner_email = f"{self.name}-owner@example.test"
        self.member_email = f"{self.name}-member@example.test"

    def dsn(self, db, role, password):
        return f"postgres://{quote(role, safe='')}:{quote(password, safe='')}@127.0.0.1:{self.pg_port}/{db}"

    def sql(self, db, statement):
        return output("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", statement, env=self.pg)

    def make_db(self, db):
        self.sql("postgres", f'CREATE DATABASE "{db}"')
        self.cleanup.callback(self.sql, "postgres", f'DROP DATABASE "{db}"')

    def create_roles(self):
        for role in (self.owner_role, self.app_role):
            require(self.sql("postgres", f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'") == "",
                    f"Refusing to modify existing role {role}")
            # Provision creates the roles in a single transaction. Cleanup is registered before it runs.
            self.cleanup.callback(self.sql, "postgres", f'DROP ROLE IF EXISTS "{role}"')

    def env(self, db, storage=None, search=True):
        env = dict(
            BASE_ENV, DATABASE_URL=self.dsn(db, self.app_role, self.runtime_password),
            PENFII_MIGRATION_DATABASE_URL=self.dsn(db, self.owner_role, self.owner_password),
            PENFII_PROVISION_DATABASE_URL=self.dsn(db, self.pg_user, self.pg_password),
            PENFII_DB_OWNER_PASSWORD=self.owner_password,
            PENFII_DB_RUNTIME_PASSWORD=self.runtime_password,
            PENFII_BIND=self.origin.removeprefix("http://"), PENFII_PUBLIC_URL=self.origin,
            PENFII_ALLOWED_ORIGINS=self.origin, PENFII_SESSION_TTL_SECONDS="43200",
            PENFII_MESSAGE_BODY_MAX_BYTES="65536", PENFII_INVITE_TTL_SECONDS="604800",
            PENFII_FILE_MAX_BYTES="104857600", PENFII_MESSAGE_FILE_MAX_COUNT="10",
            PENFII_MESSAGE_FILE_MAX_BYTES="209715200",
        )
        if storage:
            env.update(PENFII_S3_ENDPOINT=storage, PENFII_S3_BUCKET=self.name,
                       PENFII_S3_ACCESS_KEY="qa-upgrade", PENFII_S3_SECRET_KEY=self.s3_password)
        if search:
            env.update(PENFII_OPENSEARCH_URL=self.search.origin, PENFII_OPENSEARCH_INDEX_PREFIX=self.name)
        return env

    def provision(self, binary, db):
        run(binary / "admin-cli", "db-provision", "--owner-role", self.owner_role,
            "--runtime-role", self.app_role, env=self.env(db))

    def cli(self, binary, db, *args, **kwargs):
        return output(binary / "admin-cli", *args, env=self.env(db), **kwargs)

    def account(self, legacy, *args):
        text = self.cli(legacy, self.db, *args, "--password-stdin", input=(self.password + "\n").encode())
        return dict(line.split() for line in text.splitlines())

    def login(self, email):
        http = Http(self.origin)
        http.request("POST", "/v1/session/login", {"email": email, "password": self.password})
        return http.request

    @contextmanager
    def server(self, binary, db, storage, label, search=True):
        path = self.scratch / f"{label}.log"
        with path.open("wb") as log:
            with subprocess.Popen([binary / "core-api"], env=self.env(db, storage, search),
                                  stdout=log, stderr=subprocess.STDOUT) as process:
                def ready():
                    require(process.poll() is None,
                            f"{label} exited before readiness:\n{path.read_text()[-4000:]}")
                    try:
                        Http(self.origin).request("GET", "/readyz", raw=True)
                    except (OSError, RuntimeError, http.client.HTTPException):
                        return False
                    return True
                try:
                    wait_for(label, ready)
                    yield
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=30)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
                            raise RuntimeError(f"{label} did not shut down cleanly")

    def storage(self, suffix, archive=None):
        name = f"{self.name}-{suffix}"
        # The create output is the ID of the owned container. Its /data volume is anonymous,
        # so rm -v cannot remove a named volume from another run.
        env = dict(BASE_ENV, MINIO_ROOT_USER="qa-upgrade", MINIO_ROOT_PASSWORD=self.s3_password)
        container = output(
            "docker", "create", "--name", name, "-v", "/data", "-p", "127.0.0.1::9000",
            "-e", "MINIO_ROOT_USER", "-e", "MINIO_ROOT_PASSWORD", S3_IMAGE, "server", "/data", env=env,
        )
        self.cleanup.callback(run, "docker", "rm", "-fv", container, stdout=subprocess.DEVNULL)
        if archive:
            with archive.open("rb") as data:
                run("docker", "run", "--rm", "-i", "--network", "none", "--volumes-from", container,
                    "--entrypoint", "tar", TAR_IMAGE, "-xzf", "-", "-C", "/data", stdin=data)
        return container, self.start_storage(container)

    def start_storage(self, container):
        output("docker", "start", container)
        origin = "http://" + output("docker", "port", container, "9000/tcp")
        def ready():
            try:
                Http(origin).request("GET", "/minio/health/ready", raw=True)
            except (OSError, RuntimeError, http.client.HTTPException):
                return False
            # The health endpoint can say ready while the S3 API still answers 503 (not initialised): a server that starts in
            # that window cannot confirm its bucket and its first upload fails. An unsigned request must get an answer that
            # is not 503 (403 or 404 once the API is up).
            try:
                Http(origin).request("GET", f"/{self.name}", raw=True, expected=403)
            except RuntimeError as error:
                return "HTTP 503" not in str(error)
            except (OSError, http.client.HTTPException):
                return False
            return True
        wait_for("private object store", ready)
        return origin

    def rows(self, db, table):
        return json.loads(self.sql(db, f"""
            SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]')
            FROM penfii.{table} t
        """))

    def snapshot(self, db):
        return {
            table: self.rows(db, table)
            for table in (*BODIES, *RELATIONS, *EFFECTS, *ENVELOPES, "_sqlx_migrations", "doc_backrefs")
            if self.sql(db, f"SELECT to_regclass('penfii.{table}')") != ""
        }

    def drain(self):
        wait_for("legacy event delivery", lambda: self.sql(self.db, """
            SELECT count(*) FROM penfii.consumer_receipts WHERE state IN ('PENDING', 'RUNNING')
        """) == "0")
        require(self.sql(self.db, "SELECT count(*) FROM penfii.consumer_receipts WHERE state='DEAD'") == "0",
                "Legacy seed produced dead event deliveries")

    def backup(self, container):
        dump = self.scratch / "penfii.dump"
        # Self-hosting's database-only restore check takes and verifies the PostgreSQL dump.
        run("bash", ROOT / "docker/scripts/restore-check.sh", env=dict(
            self.pg, PG_EXEC="env", PGSUPERUSER=self.pg_user, SOURCE_DB=self.db,
            SCRATCH_DB=self.db + "_restore_check", PENFII_DB_RUNTIME_USER=self.app_role,
            DUMP_FILE=str(dump),
        ))
        # Use the same paused volume archive operation as restore-rehearsal.sh.
        archive = self.scratch / "penfii-files.tar.gz"
        output("docker", "stop", container)
        with archive.open("wb") as dest:
            run("docker", "run", "--rm", "--network", "none", "--volumes-from", f"{container}:ro",
                "--entrypoint", "tar", TAR_IMAGE, "-czf", "-", "-C", "/data", ".", stdout=dest)
        # The published port changes when the container restarts: servers started later use this origin.
        storage = self.start_storage(container)
        sums = {file: checksum(file) for file in (dump, archive)}
        return dump, archive, sums, storage

    def restore_db(self, legacy, db, dump, analyze=True):
        """The documented restore path: roles, load of the dump, provisioning again, then ANALYZE (a dump carries no planner
        statistics; a Ticket read on a large restored database can run into the statement timeout without them, PFI-111).
        `analyze=False` only for the rehearsal that shows what a database without statistics does."""
        self.make_db(db)
        self.provision(legacy, db)
        run("pg_restore", "--clean", "--if-exists", "--exit-on-error", "-d", db, dump, env=self.pg)
        self.provision(legacy, db)
        if analyze:
            self.sql(db, "ANALYZE")

    def remove_search_data(self):
        rows = self.search.request(
            "GET", f"/_cat/indices/{self.name}-*?format=json&h=index&allow_no_indices=true",
        )
        for row in rows:
            index = row["index"]
            require(index.startswith(self.name + "-"), "Unexpected OpenSearch index in cleanup")
            self.search.request("DELETE", "/" + quote(index, safe=""))

    def legacy_schema(self, db):
        """What is left of the old shapes: JSON body columns, nullable Markdown columns, co-editing tables."""
        columns = " OR ".join(
            f"(table_name = '{table}' AND column_name IN ({', '.join(repr(c) for c in (legacy, schema) if c)}))"
            for table, (_, legacy, schema) in BODIES.items()
        )
        markdown = " OR ".join(
            f"(table_name = '{table}' AND column_name = '{legacy}_md')" for table, (_, legacy, _) in BODIES.items()
        )
        return json.loads(self.sql(db, f"""
            SELECT jsonb_build_object(
              'jsonColumns', (SELECT count(*) FROM information_schema.columns
                              WHERE table_schema = 'penfii' AND ({columns})),
              'nullableMarkdown', (SELECT count(*) FROM information_schema.columns
                                   WHERE table_schema = 'penfii' AND is_nullable = 'YES' AND ({markdown})),
              'collabTables', (SELECT count(*) FROM pg_tables
                               WHERE schemaname = 'penfii' AND tablename IN ('doc_collab_state', 'doc_collab_updates')))
        """))

    def check_dropped(self, db):
        left = self.legacy_schema(db)
        require(left == {"jsonColumns": 0, "nullableMarkdown": 0, "collabTables": 0},
                f"migrate did not finish the release step (M17): {left}")
        print("PASS: JSON body columns and co-editing tables dropped, Markdown columns NOT NULL", flush=True)

    def check_failed_upgrade(self, candidate, bad_db, fixture):
        intact = self.legacy_schema(bad_db)
        good = self.sql(bad_db, f"SELECT content::text FROM penfii.doc_pages WHERE id = '{fixture.page}'")
        # This is the only direct data mutation in the harness. Use the run's separately restored copy.
        broken = '{"qa-invalid-legacy-body":true}'
        self.sql(bad_db, f"""
            UPDATE penfii.doc_pages SET content = '{broken}'::jsonb WHERE id = '{fixture.page}'
        """)
        failure = subprocess.run([candidate / "admin-cli", "migrate"], env=self.env(bad_db),
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=60)
        require(failure.returncode != 0 and re.search(rf"doc_pages\s+{fixture.page}", failure.stdout),
                f"Migration did not report the corrupted Doc and stop:\n{failure.stdout}")
        require(json.loads(self.sql(bad_db, f"""
            SELECT jsonb_build_array(content, content_md) FROM penfii.doc_pages WHERE id = '{fixture.page}'
        """)) == [json.loads(broken), None], "Failure changed or converted the corrupted source")
        # The SQL migrations added the Markdown columns; the release step that drops the old ones must not have run.
        left = self.legacy_schema(bad_db)
        require(intact["jsonColumns"] > 0 and intact["collabTables"] == 2
                and left == dict(intact, nullableMarkdown=len(BODIES)),
                f"A failed conversion dropped part of the old schema (M17): {intact} -> {left}")
        startup = subprocess.run([candidate / "core-api"], env=self.env(bad_db),
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=30)
        require(startup.returncode != 0 and "not converted to Markdown yet" in startup.stdout
                and "doc_pages" in startup.stdout, f"core-api did not refuse the partial migration:\n{startup.stdout}")
        print("PASS: corrupted row reported, original preserved, nothing dropped, and core-api refused startup",
              flush=True)
        # M17: once the row is put right, the same migrate finishes the conversion, and a second run changes nothing.
        self.sql(bad_db, f"UPDATE penfii.doc_pages SET content = $qa${good}$qa$::jsonb WHERE id = '{fixture.page}'")
        fixed = self.cli(candidate, bad_db, "migrate")
        print(fixed)
        require(re.search(r"doc_pages: [1-9]\d* converted", fixed) and "old JSON body columns are dropped" in fixed,
                f"The fixed database did not finish its conversion:\n{fixed}")
        self.check_dropped(bad_db)
        after = self.snapshot(bad_db)
        again = self.cli(candidate, bad_db, "migrate")
        require(not re.search(r": [1-9]\d* converted", again) and self.snapshot(bad_db) == after,
                f"A second migrate of the fixed database changed something:\n{again}")
        print("PASS: after the corrupted row is fixed, migrate completes (old columns dropped) and a second run is a "
              "no-op", flush=True)


def checksum(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def stable_rows(rows, columns, ignore=()):
    return sorted(json.dumps({col: row[col] for col in columns if col not in ignore}, sort_keys=True)
                  for row in rows)


def check_rows(before, after, ignore=()):
    columns = before[0].keys() if before else ()
    return stable_rows(before, columns, ignore) == stable_rows(after, columns, ignore)


def legacy_tokens(value):
    if isinstance(value, list):
        for child in value:
            yield from legacy_tokens(child)
    elif isinstance(value, dict):
        if value.get("type") == "text":
            yield from re.findall(r"quartz[a-z]+", value["text"])
        props = value.get("props") or value.get("attrs") or {}
        if value.get("type") == "reference":
            yield f"penfii:{props['kind'].lower()}/{props['id']}"
        if value.get("type") == "mention":
            yield f"penfii:user/{props['userId']}"
        if props.get("url", "").startswith("/v1/files/"):
            yield f"penfii:file/{props['url'].split('/')[3]}"
        for key in ("blocks", "children", "content", "rows", "cells"):
            yield from legacy_tokens(value.get(key))


def check_short_text(work):
    """PFI-106: the five short fields that were plain text read back literally (escaped once) after `migrate`."""
    queries = {
        "sprint goal": "SELECT goal FROM penfii.sprints WHERE name = 'qa-upgrade-sprint'",
        "milestone description": "SELECT description FROM penfii.milestones WHERE name = 'qa-upgrade-milestone'",
        "team description": "SELECT description FROM penfii.teams WHERE name = 'qa-upgrade-team'",
        "channel description": "SELECT description FROM penfii.channels WHERE description LIKE 'a%' ORDER BY id LIMIT 1",
        "status reason": "SELECT data->>'reason' FROM penfii.activity_entries WHERE activity_kind = 'ticket.status_changed' LIMIT 1",
    }
    for field, (_, expected) in SHORT_TEXT.items():
        actual = work.sql(work.db, queries[field])
        require(actual == expected, f"{field}: read {actual!r} after the upgrade, expected the literal form {expected!r}")


def compare_conversion(before, after, report, fixture):
    problems = []

    def check(condition, failure):
        if not condition:
            problems.append(failure)

    for table, (keys, legacy, schema) in BODIES.items():
        source = {tuple(row[k] for k in keys): row for row in before[table]}
        upgraded = {tuple(row[k] for k in keys): row for row in after[table]}
        check(bool(source), f"{table} legacy fixture is empty")
        check(source.keys() == upgraded.keys(), f"{table} row IDs or counts changed")
        for key in source.keys() & upgraded.keys():
            old, new = source[key], upgraded[key]
            # M17: the release step drops the JSON body and its schema version once every row has its Markdown.
            check(legacy not in new and (schema is None or schema not in new),
                  f"{table} {key}: the old body columns were not dropped")
            check(all(old[col] == new.get(col) for col in old if col not in (legacy, schema, "content_hash")),
                  f"{table} {key}: timestamps or other recorded fields changed")
            md = new.get(legacy + "_md")
            check(isinstance(md, str), f"{table} {key}: missing Markdown")
            if not isinstance(md, str) or old[legacy] is None:
                continue
            check(all(token in md for token in legacy_tokens(old[legacy])),
                  f"{table} {key}: lost seeded text or link")
            if "content_hash" in old:
                check(new["content_hash"] == hashlib.sha256(md.encode()).hexdigest(),
                      f"{table} {key}: incorrect content hash")

    for table in (*RELATIONS, *EFFECTS):
        check(check_rows(before[table], after[table]), f"{table} changed during migration")
    for table, (body, schema) in ENVELOPES.items():
        # v0.5.4 never writes draft_conflicts (the table exists, nothing inserts into it): an empty table is correct.
        check(bool(before[table]) or table == "draft_conflicts", f"{table} legacy fixture is empty")
        check(check_rows(before[table], after[table], (body, schema)),
              f"{table} IDs, revisions or timestamps changed")
        original = {row.get("id") or (row["ticket_id"], row["revision_no"]): row for row in before[table]}
        for row in after[table]:
            key = row.get("id") or (row["ticket_id"], row["revision_no"])
            old = original.get(key)
            if old is None:
                continue
            expected = old[body].get("description") if table == "ticket_revisions" else old[body]
            actual = row[body].get("description") if table == "ticket_revisions" else row[body]
            check(row[schema] == 2 and isinstance(actual, str)
                  and all(token in actual for token in legacy_tokens(expected)),
                  f"{table} {key}: legacy content is not preserved as Markdown v2")
            if table == "ticket_revisions":
                check({k: v for k, v in old[body].items() if k != "description"}
                      == {k: v for k, v in row[body].items() if k != "description"},
                      f"{table} {key}: other snapshot fields changed")
    expected_backrefs = {
        ("DOC", fixture.page, fixture.target), ("DOC", fixture.page, fixture.restricted),
    }
    actual_backrefs = {
        (row["source_kind"], row["source_id"], row["target_doc_id"])
        for row in after.get("doc_backrefs", [])
    }
    check(actual_backrefs == expected_backrefs, "New doc_backrefs does not match the seeded references")

    doc = next((row["content_md"] for row in after["doc_pages"] if row["id"] == fixture.page), "") or ""
    for marker in ("## quartzheading", "- quartzbullet", "1. quartzordered", "- [x] quartzchecked",
                   "- [ ] quartzunchecked", "quartz\\|pipe", "```rust", "```mermaid", "quartznode --> B"):
        check(marker in doc, f"Document Markdown lost {marker!r}")
    messages = {row["id"]: row for row in after["messages"]}
    check(messages.get(fixture.gone, {}).get("body_md") == "", "Tombstone body is not empty Markdown")
    comments = {row["id"]: row for row in after["ticket_comments"]}
    removed = comments.get(fixture.deleted_comment, {})
    check(removed.get("body_md") == "" and removed.get("deleted_at"), "A deleted comment is not empty Markdown")
    check(comments.get(fixture.marked_comment, {}).get("body_md") == "**quartzbold `quartzcodeword`, quartzend**",
          "A bold comment with code in it lost its emphasis")
    check("quartzwidget" in (comments.get(fixture.widget_comment, {}).get("body_md") or ""),
          "An unknown node lost its attributes")
    webhook = messages.get(fixture.webhook, {}).get("body_md") or ""
    check("\\*literal\\*" in webhook, "Webhook text lost its literal asterisks")
    losses = set(re.findall(r"expression not kept: (\S+) x\d+", report))
    check(losses <= LOSSES, f"Unexpected migration loss kinds: {sorted(losses - LOSSES)}")
    check({"textColor", "backgroundColor", "underline"} <= losses,
          f"Expected legacy color and underline losses were not reported: {sorted(losses)}")
    return problems


def check_files(work, db, api, fixture):
    for fid, content in fixture.files.items():
        # A Doc's file is read by its file id; a file attached to a message only through its attachment id.
        attachment = work.sql(db, f"SELECT id FROM penfii.message_attachments WHERE file_id = '{fid}'")
        path = f"/v1/attachments/{attachment}/content" if attachment else f"/v1/files/{fid}/content"
        got = api("GET", path, raw=True)
        require(got == content, f"File {fid} bytes differ")


def check_reindex(work, candidate, workspace, fixture, api):
    print(work.cli(candidate, work.db, "search-reindex"))
    status = work.cli(candidate, work.db, "search-status")
    print(status)
    require("phase=" in status and "dead deliveries:" not in status and "prefix check:" not in status,
            "Search status does not show a ready index without dead deliveries")
    for kind, word, expected in (
        ("doc", "quartzheading", fixture.page),
        ("doc", "quartzdoccomment", fixture.page),
        ("ticket", "quartzdescription", fixture.ticket),
        ("ticket", "quartzcomment", fixture.ticket),
        ("message", "quartzmessageafter", fixture.root),
        ("message", "quartzthread", fixture.reply),
        ("message", "quartzdm", fixture.dm),
        ("message", "quartzwebhook", fixture.webhook),
    ):
        result = api("GET", f"/v1/workspaces/{workspace}/search?q={word}&kind={kind}")
        require(any(hit["id"] == expected for hit in result["results"]),
                f"Reindex did not find expected {kind} for {word}")


RULE_ACTIONS = ({"kind": "comment", "params": {"text": "qa"}},
                {"kind": "comment", "params": {"format": "markdown", "text": "**qa**"}},
                {"kind": "update_fields", "params": {"priority": "HIGH"}})


LEGACY_SHAPE = re.compile(r'"(type|content)":\s*(\[|"(paragraph|heading|text|doc)")')


def check_markdown_reads(api, fixture):
    """The upgraded API returns the converted bodies as Markdown, with no legacy rich-text JSON left."""
    doc = api("GET", f"/v1/docs/{fixture.page}")
    body = doc.get("contentMd")
    require(isinstance(body, str) and re.search(r"(?m)^## quartzheading", body) and "- [x] quartzchecked" in body,
            f"Doc is not Markdown: keys {sorted(doc)}")
    require(not LEGACY_SHAPE.search(json.dumps(doc)), "Doc still carries legacy rich-text JSON")
    print(f"  Doc contentMd: {body[:120]!r}", flush=True)
    for path, field, needle, what in (
        (f"/v1/tickets/{fixture.ticket}", "descriptionMd", r"quartzdescription", "Ticket description"),
        (f"/v1/tickets/{fixture.ticket}/comments", "bodyMd", r"quartzcomment", "Ticket comment"),
        (f"/v1/tickets/{fixture.ticket}/comments", "bodyMd", r"quartzblockcomment[\s\S]*```\nquartzblockcode",
         "Ticket comment stored as blocks"),
        (f"/v1/docs/{fixture.page}/comments", "bodyMd", r"quartzdoccomment", "Doc comment"),
        (f"/v1/conversations/{fixture.channel}/messages", "bodyMd", r"quartzmessageafter", "Channel message"),
        (f"/v1/conversations/{fixture.channel}/messages", "bodyMd", r"quartzwebhook \\\*literal\\\*",
         "Webhook message (literal, escaped)"),
    ):
        value = api("GET", path)
        items = value if isinstance(value, list) else value.get("items", value.get("messages", [value]))
        items = items if isinstance(items, list) else [items]
        found = [item.get(field) for item in items if isinstance(item, dict)]
        hit = [text for text in found if isinstance(text, str) and re.search(needle, text)]
        require(hit, f"{what}: no {field} matching {needle!r} in {json.dumps(value)[:600]}")
        require(not LEGACY_SHAPE.search(json.dumps(hit)), f"{what}: legacy rich-text JSON in {hit}")
        print(f"  {what} {field}: {hit[0][:120]!r}", flush=True)
    print("PASS: the upgraded API returns Markdown for converted Docs, Tickets, comments and messages", flush=True)


def seed_rule(work, api, workspace, fixture):
    """A rule saved before stamping (no `format` on its text action), made through the upgraded API.

    v0.5.4 has no automation and a database made by an older development build cannot be upgraded (migration 8 was
    changed after it was applied), so rules can only exist after the upgrade. The migration step stamps them when it
    runs again: this is the only way the hook meets stored rules outside the unit tests.
    """
    project = work.sql(work.db, f"SELECT project_id FROM penfii.tickets WHERE id = '{fixture.ticket}'")
    rule = api("POST", "/v1/automation/rules", {
        "workspaceId": workspace, "scopeKind": "PROJECT", "projectId": project, "name": "qa-upgrade-rule",
        "definition": {"schema": 1, "trigger": {"kind": "EVENT", "eventKind": "ticket.updated"},
                       "branches": [{"actions": list(RULE_ACTIONS)}],
                       "scope": {"projectIds": [project], "channelIds": []}},
    })["id"]
    return rule, {table: work.rows(work.db, table) for table in EFFECTS}


def check_stamping(work, candidate, rule_before):
    rule, effects = rule_before
    def formats():
        return json.loads(work.sql(work.db, f"""
            SELECT coalesce(jsonb_agg(a->'params'->'format' ORDER BY i), '[]')
            FROM penfii.automation_rule_versions v,
                 jsonb_array_elements(v.definition->'branches'->0->'actions') WITH ORDINALITY AS t(a, i)
            WHERE v.rule_id = '{rule}'
        """))
    require(formats() == [None, "markdown", None], f"Seeded rule should have no stamp yet: {formats()}")
    out = work.cli(candidate, work.db, "migrate")
    require(formats() == ["plain", "markdown", None], f"migrate did not stamp exactly the text action: {formats()}")
    require({table: work.rows(work.db, table) for table in EFFECTS} == effects,
            "Stamping created events, deliveries or inbox items")
    snapshot = work.rows(work.db, "automation_rule_versions")
    work.cli(candidate, work.db, "migrate")
    require(work.rows(work.db, "automation_rule_versions") == snapshot, "A second migrate changed the stamped rule")
    print("PASS: a rule made after the upgrade is stamped format=plain by migrate, once, without side effects",
          flush=True)


def rehearse(work, legacy, candidate):
    work.search.request("GET", "/")
    work.cleanup.callback(work.remove_search_data)
    work.create_roles()
    work.make_db(work.db)
    work.provision(legacy, work.db)
    print(work.cli(legacy, work.db, "migrate"))
    owner = work.account(legacy, "bootstrap", "--email", work.owner_email,
                         "--display-name", "qa-upgrade-owner", "--workspace-name", work.name,
                         "--time-zone", "UTC")
    workspace = owner["workspace_id"]
    member = work.account(legacy, "create-user", "--email", work.member_email,
                          "--display-name", "qa-upgrade-member", "--workspace", workspace)["user_id"]
    container, storage = work.storage("source")
    with work.server(legacy, work.db, storage, "v054"):
        api = work.login(work.owner_email)
        fixture = seed(api, workspace, owner["user_id"], member)
        check_files(work, work.db, api, fixture)
        member_api = work.login(work.member_email)
        member_api("GET", f"/v1/docs/{fixture.restricted}", expected=404)
        work.drain()
    # The reason of a status change is typed in the web app; the seed's status change has none, so a plain reason is written
    # into this scratch database as v0.5.4 stored it (a string in the entry's data).
    work.sql(work.db, "UPDATE penfii.activity_entries SET data = jsonb_set(data, '{reason}', to_jsonb("
             f"'{SHORT_TEXT['status reason'][0]}'::text)) WHERE activity_kind = 'ticket.status_changed'")
    before = work.snapshot(work.db)
    require(before["message_mentions"] and before["inbox_items"], "Seed lacks mentions or inbox items")
    require(before["doc_page_targets"] and before["doc_page_files"], "Seed lacks derived Doc relations")
    print("PASS: v0.5.4 fixtures seeded through the legacy API and CLI", flush=True)
    dump, archive, sums, storage = work.backup(container)
    print("PASS: paused PostgreSQL and object-store backup", flush=True)

    issues = []
    def phase(name, action):
        try:
            action()
        except (RuntimeError, subprocess.SubprocessError, URLError) as error:
            issues.append(f"{name}: {error}")

    def successful_upgrade():
        migration = work.cli(candidate, work.db, "migrate")
        print(migration)
        after = work.snapshot(work.db)
        preservation = compare_conversion(before, after, migration, fixture)
        issues.extend(preservation)
        check_short_text(work)
        work.check_dropped(work.db)
        again = work.cli(candidate, work.db, "migrate")
        require(not re.search(r": [1-9]\d* converted", again) and work.snapshot(work.db) == after,
                "Second migrate changed data or repeated conversions")
        work.check_dropped(work.db)
        check_short_text(work)
        print("PASS: running migrate twice is a no-op, and no short text was escaped twice", flush=True)
        with work.server(candidate, work.db, storage, "upgraded"):
            print("PASS: upgraded core-api passed readiness", flush=True)
            api = work.login(work.owner_email)
            check_files(work, work.db, api, fixture)
            member_api = work.login(work.member_email)
            member_api("GET", f"/v1/docs/{fixture.restricted}", expected=404)
            check_reindex(work, candidate, workspace, fixture, api)
            check_markdown_reads(api, fixture)
            rule_before = seed_rule(work, api, workspace, fixture)
        print("PASS: OpenSearch rebuild and search, file bytes and access permissions", flush=True)
        for table in EFFECTS:
            require(work.rows(work.db, table) == before[table], f"{table} changed after upgraded startup")
        check_stamping(work, candidate, rule_before)
        if not preservation:
            print("PASS: conversion preserved content, history, derived rows and side effects", flush=True)

    def failed_upgrade():
        bad_db = work.db + "_broken"
        work.restore_db(legacy, bad_db, dump)
        work.check_failed_upgrade(candidate, bad_db, fixture)

    def rollback():
        restored = work.db + "_restored"
        require(all(checksum(path) == sha for path, sha in sums.items()), "Backup checksum mismatch")
        work.restore_db(legacy, restored, dump)
        require(work.snapshot(restored) == before, "Restored database differs from the v0.5.4 snapshot")
        _, restored_storage = work.storage("restored", archive)
        with work.server(legacy, restored, restored_storage, "restored", search=False):
            api = work.login(work.owner_email)
            page = api("GET", f"/v1/docs/{fixture.page}")
            ticket = api("GET", f"/v1/tickets/{fixture.ticket}")
            require("quartzheading" in json.dumps(page["content"]), "Restored legacy Doc is missing")
            require("quartzdescription" in json.dumps(ticket["description"]), "Restored legacy Ticket is missing")
            check_files(work, restored, api, fixture)
        print("PASS: backup restores the v0.5.4 data and uploaded bytes and starts v0.5.4", flush=True)

    phase("Upgrade and reindex", successful_upgrade)
    phase("Forced failure", failed_upgrade)
    phase("Rollback", rollback)
    require(not issues, "\n".join(issues))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-port", type=int, required=True, help="Loopback PostgreSQL test port")
    parser.add_argument("--pg-user", default="penfii", help="Test PostgreSQL administrator")
    parser.add_argument("--search-port", type=int, required=True, help="Loopback OpenSearch test port")
    parser.add_argument("--legacy-bin-dir", type=Path, help="Reuse binaries built from pinned v0.5.4")
    parser.add_argument("--candidate-bin-dir", type=Path, help="Reuse binaries built from this checkout")
    args = parser.parse_args()
    for port in (args.pg_port, args.search_port):
        if not 1 <= port <= 65535:
            parser.error("Ports must be between 1 and 65535")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
    with tempfile.TemporaryDirectory(prefix="qa-pfi103-") as directory, ExitStack() as cleanup:
        scratch = Path(directory)
        legacy = args.legacy_bin_dir
        if legacy is None:
            tree = scratch / "v054"
            run("git", "worktree", "add", "--detach", tree, LEGACY)
            cleanup.callback(run, "git", "worktree", "remove", tree)
            legacy = build(tree, scratch / "legacy-target")
        candidate = args.candidate_bin_dir
        if candidate is None:
            candidate = build(ROOT, ROOT / "server/target")
        legacy, candidate = legacy.resolve(), candidate.resolve()
        # v0.5.4's admin-cli has no --version: a binary built here is the pinned commit; a supplied one must not know
        # the Markdown conversion (its migrator never mentions the `_md` body columns).
        if args.legacy_bin_dir is not None:
            require(b"content_md" not in (legacy / "admin-cli").read_bytes(),
                    "Legacy binary must be built from v0.5.4, before the Markdown conversion")
        print(f"Legacy source {LEGACY}, candidate checkout {output('git', 'rev-parse', 'HEAD')}", flush=True)
        rehearse(Rehearsal(args, scratch, cleanup), legacy, candidate)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.SubprocessError, URLError) as error:
        raise SystemExit(f"FAIL: {error}") from None
