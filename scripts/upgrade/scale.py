#!/usr/bin/env python3
"""Rehearse the v0.5.4 -> this checkout upgrade, and the recoveries around it, with a large synthetic data set (PFI-111).

Runs on disposable loopback services like v054.py (which it builds on and does not replace): a fixed-seed data set written
through the v0.5.4 HTTP API (scale_seed.py), then backup, `migrate` with its time and memory, an invariant comparison
before and after, a second `migrate`, the upgraded server and search, the 7-day webhook receipt sweep, the Doc tree repair
for mixed Projects, and restores of the pre-upgrade and the v0.6 backups. Prints one JSON report at the end.

    python3 scripts/upgrade/scale.py --pg-port P --search-port S --profile smoke|mid|full \\
        --legacy-bin-dir DIR --candidate-bin-dir DIR [--seed N] [--report FILE]

`--pg-user` and the password (QA_UPGRADE_PG_PASSWORD) are those of a disposable PostgreSQL superuser.
"""

import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import threading
import time
from urllib.error import URLError

from scale_seed import PROFILES, Bulk
from seed_v054 import SHORT_TEXT, seed
from v054 import (BODIES, EFFECTS, ENVELOPES, RELATIONS, Http, Rehearsal, check_files, check_markdown_reads,
                  checksum, check_short_text, output, require, run, wait_for)

SHORT_TEXT_COLUMNS = {"activity_entries": {"data"}, "sprints": {"goal"}, "milestones": {"description"}, "teams": {"description"},
                      "channels": {"description"}}
TOKEN = "zq[a-z]{14}"
PASSES = []


def say(line):
    print(line, flush=True)


def passed(line):
    PASSES.append(line)
    say(f"PASS: {line}")


class Scale(Rehearsal):
    def __init__(self, args, scratch, cleanup):
        super().__init__(args, scratch, cleanup)
        self.name = f"fu-chat-attachments-{self.name.rsplit('-', 1)[1]}"
        self.db = self.name.replace("-", "_")
        self.owner_role, self.app_role = self.db + "_owner", self.db + "_app"
        self.owner_email = f"{self.name}-owner@example.test"
        self.member_email = f"{self.name}-member@example.test"
        self.report = {}
        self.pg_container = args.pg_container

    def make_db(self, db):
        # FORCE: an autovacuum worker on a large database can still hold a session when cleanup drops it.
        self.sql("postgres", f'CREATE DATABASE "{db}"')
        self.cleanup.callback(self.sql, "postgres", f'DROP DATABASE IF EXISTS "{db}" WITH (FORCE)')

    # ---- measuring -------------------------------------------------------------------------------------------
    def timed(self, binary, db, *args):
        """Runs an admin-cli command under /usr/bin/time: (stdout, seconds, peak resident KiB of the command)."""
        start = time.monotonic()
        done = subprocess.run(["/usr/bin/time", "-v", binary / "admin-cli", *args], env=self.env(db),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        seconds = time.monotonic() - start
        rss = re.search(r"Maximum resident set size \(kbytes\): (\d+)", done.stderr)
        require(done.returncode == 0, f"admin-cli {' '.join(args)} failed:\n{done.stdout[-3000:]}\n{done.stderr[-2000:]}")
        return done.stdout, round(seconds, 1), int(rss.group(1)) if rss else None

    def sample_postgres(self, stop, peaks):
        while not stop.is_set():
            try:
                text = output("docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", self.pg_container)
                used = text.split("/")[0].strip()
                number = float(re.match(r"[\d.]+", used).group())
                unit = used[len(re.match(r"[\d.]+", used).group()):]
                mib = number * {"B": 1 / 1048576, "KiB": 1 / 1024, "MiB": 1, "GiB": 1024}.get(unit, 0)
                peaks.append(mib)
            except (subprocess.SubprocessError, AttributeError, ValueError):
                pass
            stop.wait(2)

    def measure(self, label, action):
        """Runs `action()` and records its seconds, the database growth and the peak memory of the PostgreSQL container."""
        before = int(self.sql(self.db, "SELECT pg_database_size(current_database())"))
        lsn = self.sql(self.db, "SELECT pg_current_wal_lsn()")
        stop, peaks = threading.Event(), []
        sampler = threading.Thread(target=self.sample_postgres, args=(stop, peaks), daemon=True)
        sampler.start()
        start = time.monotonic()
        try:
            result = action()
        finally:
            stop.set()
            sampler.join()
        seconds = round(time.monotonic() - start, 1)
        wal = int(self.sql(self.db, f"SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '{lsn}')"))
        after = int(self.sql(self.db, "SELECT pg_database_size(current_database())"))
        self.report.setdefault("stages", {})[label] = {
            "seconds": seconds, "database_bytes_before": before, "database_bytes_after": after,
            "wal_bytes": wal, "postgres_container_peak_mib": round(max(peaks), 0) if peaks else None,
        }
        say(f"  {label}: {seconds}s, database {before / 1e6:.0f} -> {after / 1e6:.0f} MB, WAL {wal / 1e6:.0f} MB, "
            f"postgres container peak {self.report['stages'][label]['postgres_container_peak_mib']} MiB")
        return result

    # ---- invariants ------------------------------------------------------------------------------------------
    def columns(self, db):
        rows = self.sql(db, "SELECT table_name || ' ' || column_name FROM information_schema.columns "
                            "WHERE table_schema = 'penfii' ORDER BY table_name, ordinal_position")
        tables = {}
        for line in rows.splitlines():
            table, column = line.split(" ", 1)
            tables.setdefault(table, []).append(column)
        return tables

    def fingerprints(self, db, shape):
        """{table: 'rows:md5'} over the columns in `shape` ({table: [columns]}), ordered by the row text itself."""
        out = {}
        for table, columns in shape.items():
            if not columns or self.sql(db, f"SELECT to_regclass('penfii.{table}')") == "":
                continue
            pairs = ", ".join(f"'{c}', t.\"{c}\"" for c in columns)
            row = f"jsonb_build_object({pairs})::text"
            out[table] = self.sql(db, f"SELECT count(*) || ':' || coalesce(md5(string_agg(md5({row}), '' ORDER BY {row})), '') "
                                      f"FROM penfii.{table} t")
        return out

    def sans_bodies(self, columns):
        """The column set a body table keeps through the conversion: not the JSON body, its schema version or the hash."""
        shape = {}
        for table, columns_of in columns.items():
            drop = set()
            if table in BODIES:
                _, legacy, schema = BODIES[table]
                drop |= {legacy, schema, "content_hash"}
            if table in ENVELOPES:
                drop |= set(ENVELOPES[table])
            if table in ("doc_collab_state", "doc_collab_updates", "_sqlx_migrations"):
                drop |= set(columns_of)
            # PFI-106: short text fields that were plain text are written once as literal Markdown (checked by name below).
            drop |= SHORT_TEXT_COLUMNS.get(table, set())
            shape[table] = [c for c in columns_of if c not in drop]
        return shape

    def key_expr(self, table, alias="t"):
        return "concat_ws('/', " + ", ".join(f"{alias}.{k}::text" for k in BODIES[table][0]) + ")"

    def record_tokens(self, db):
        """Before the upgrade: the word each legacy JSON body carries, by row, in a table of the scratch database."""
        self.sql(db, "DROP SCHEMA IF EXISTS qa_scale CASCADE")
        self.sql(db, "CREATE SCHEMA qa_scale")
        self.sql(db, "CREATE TABLE qa_scale.tokens (tbl text NOT NULL, key text NOT NULL, token text NOT NULL)")
        for table, (keys, legacy, _) in BODIES.items():
            self.sql(db, f"INSERT INTO qa_scale.tokens SELECT '{table}', {self.key_expr(table)}, "
                         f"substring(t.{legacy}::text from '{TOKEN}') FROM penfii.{table} t "
                         f"WHERE t.{legacy}::text ~ '{TOKEN}'")
        for table in ("ticket_revisions",):
            self.sql(db, f"INSERT INTO qa_scale.tokens SELECT '{table}', concat_ws('/', t.ticket_id::text, t.revision_no::text), "
                         f"substring(t.snapshot::text from '{TOKEN}') FROM penfii.{table} t WHERE t.snapshot::text ~ '{TOKEN}'")
        return int(self.sql(db, "SELECT count(*) FROM qa_scale.tokens"))

    def check_tokens(self, db):
        """After the upgrade: every recorded word is in the Markdown of its row; no body is missing; hashes are right."""
        missing = {}
        for table, (keys, legacy, _) in BODIES.items():
            md = legacy + "_md"
            lost = int(self.sql(db, f"SELECT count(*) FROM qa_scale.tokens k JOIN penfii.{table} t "
                                    f"ON k.tbl = '{table}' AND k.key = {self.key_expr(table)} "
                                    f"WHERE position(k.token in t.{md}) = 0"))
            gone = int(self.sql(db, f"SELECT count(*) FROM qa_scale.tokens k WHERE k.tbl = '{table}' AND NOT EXISTS "
                                    f"(SELECT 1 FROM penfii.{table} t WHERE {self.key_expr(table)} = k.key)"))
            nulls = int(self.sql(db, f"SELECT count(*) FROM penfii.{table} t WHERE t.{md} IS NULL"))
            if lost or gone or nulls:
                missing[table] = dict(lost_token=lost, row_missing=gone, null_markdown=nulls)
        lost = int(self.sql(db, "SELECT count(*) FROM qa_scale.tokens k JOIN penfii.ticket_revisions t "
                                "ON k.tbl = 'ticket_revisions' AND k.key = concat_ws('/', t.ticket_id::text, t.revision_no::text) "
                                "WHERE position(k.token in t.snapshot::text) = 0"))
        if lost:
            missing["ticket_revisions"] = dict(lost_token=lost)
        hashed = [t for t in BODIES if "content_hash" in self.legacy_columns.get(t, [])]
        for table in hashed:
            bad = int(self.sql(db, f"SELECT count(*) FROM penfii.{table} t WHERE t.content_hash::text <> "
                                   f"encode(sha256(convert_to(t.content_md, 'UTF8')), 'hex')"))
            if bad:
                missing[table + " content_hash"] = bad
        return missing

    def table_counts(self, db):
        return {t: int(self.sql(db, f"SELECT count(*) FROM penfii.{t}")) for t in self.columns(db)}


def sizes(work):
    return dict(database_bytes=int(work.sql(work.db, "SELECT pg_database_size(current_database())")),
                relations=work.sql(work.db, "SELECT string_agg(relname || '=' || pg_total_relation_size(c.oid), ' ' "
                                            "ORDER BY pg_total_relation_size(c.oid) DESC) FROM (SELECT oid, relname FROM pg_class "
                                            "WHERE relnamespace = 'penfii'::regnamespace AND relkind = 'r' "
                                            "ORDER BY pg_total_relation_size(oid) DESC LIMIT 8) c"))


def rehearse(work, args, legacy, candidate):
    profile = dict(PROFILES[args.profile])
    work.report.update(profile=args.profile, seed=args.seed, counts_requested=profile,
                       machine=dict(cpus=os.cpu_count(), postgres="17.12 (container, shared_buffers 2 GB)",
                                    opensearch="penfii-opensearch 2.19.8 single node, 2 GB heap",
                                    binaries="candidate: release build; legacy: v0.5.4 debug build (seeding only)"))
    work.search.request("GET", "/")
    work.cleanup.callback(work.remove_search_data)
    work.create_roles()
    work.make_db(work.db)
    work.provision(legacy, work.db)
    say(work.cli(legacy, work.db, "migrate"))
    owner = work.account(legacy, "bootstrap", "--email", work.owner_email, "--display-name", "qa-upgrade-owner",
                         "--workspace-name", work.name, "--time-zone", "UTC")
    workspace = owner["workspace_id"]
    member = work.account(legacy, "create-user", "--email", work.member_email, "--display-name", "qa-upgrade-member",
                          "--workspace", workspace)["user_id"]
    for n in range(profile["people"]):
        work.account(legacy, "create-user", "--email", f"{work.name}-p{n:03d}@example.test",
                     "--display-name", f"qa-scale-person-{n:03d}", "--workspace", workspace)
    container, storage = work.storage("source")

    started = time.monotonic()
    with work.server(legacy, work.db, storage, "v054", search=args.legacy_search):
        api = work.login(work.owner_email)
        fixture = seed(api, workspace, owner["user_id"], member)
        check_files(work, work.db, api, fixture)
        bulk = Bulk(lambda: work.login(work.owner_email), workspace, owner["user_id"], member, profile, args.seed)
        counts = bulk.seed_all(workers=args.workers)
        say(f"  bulk seed through the v0.5.4 API: {counts}")
        files = {**{fid: (hashlib.sha256(c).hexdigest(), len(c)) for fid, c in fixture.files.items()}, **bulk.files}
        mixed = mixed_trees(work, api, workspace, bulk, profile)
        work.report["seed_seconds"] = round(time.monotonic() - started, 1)
        work.report["seed_counts"] = counts
        wait_for("legacy event delivery", lambda: work.sql(work.db, "SELECT count(*) FROM penfii.consumer_receipts "
                                                                   "WHERE state IN ('PENDING', 'RUNNING')") == "0", timeout=7200)
        require(work.sql(work.db, "SELECT count(*) FROM penfii.consumer_receipts WHERE state='DEAD'") == "0",
                "Legacy seed produced dead event deliveries")
        work.report["legacy_events_drained_seconds"] = round(time.monotonic() - started, 1)
    receipts = seed_receipts(work, workspace, profile)
    work.report["receipts_seeded"] = receipts
    # The reason of a status change is typed in the web app (the seed's change has none): write a plain one as v0.5.4 stored it.
    work.sql(work.db, "UPDATE penfii.activity_entries SET data = jsonb_set(data, '{reason}', to_jsonb("
                      f"'{SHORT_TEXT['status reason'][0]}'::text)) WHERE activity_kind = 'ticket.status_changed' "
                      f"AND ticket_id = '{fixture.ticket}'")
    activity = ("SELECT md5(string_agg(md5((data - 'reason')::text), '' ORDER BY id::text)) FROM penfii.activity_entries")
    activity_before = work.sql(work.db, activity)
    columns = work.columns(work.db)
    work.legacy_columns = columns
    shape = work.sans_bodies(columns)
    before = work.fingerprints(work.db, shape)
    tokens = work.record_tokens(work.db)
    before_counts = work.table_counts(work.db)
    work.report["rows_before"] = {t: n for t, n in before_counts.items() if n}
    work.report["sizes_before"] = sizes(work)
    require(tokens > 0, "No bodies carry a token")
    say(f"  {sum(before_counts.values())} rows in {sum(1 for n in before_counts.values() if n)} tables, {tokens} tokens, "
        f"{len(files)} files, database {work.report['sizes_before']['database_bytes'] / 1e6:.0f} MB")
    passed(f"synthetic v0.5.4 data seeded (profile {args.profile}, seed {args.seed}) and fingerprinted")

    dump_started = time.monotonic()
    dump, archive, sums, storage = work.backup(container)
    work.report["backup_seconds"] = round(time.monotonic() - dump_started, 1)
    work.report["backup_bytes"] = {"dump": dump.stat().st_size, "files": archive.stat().st_size}
    passed(f"paused PostgreSQL and object-store backup ({work.report['backup_seconds']} s)")

    # ---- upgrade ---------------------------------------------------------------------------------------------
    result = {}

    def migrate():
        text, seconds, rss = work.timed(candidate, work.db, "migrate")
        result.update(text=text, seconds=seconds, rss=rss)
    work.measure("migrate", migrate)
    say(result["text"][-2500:])
    work.report["migrate"] = dict(seconds=result["seconds"], admin_cli_peak_rss_mib=round(result["rss"] / 1024),
                                  report_tail=result["text"][-1500:])
    now = work.columns(work.db)
    after = work.fingerprints(work.db, {t: [c for c in cs if c in now.get(t, [])] for t, cs in shape.items()})
    changed = sorted(t for t in before if t in after and before[t] != after[t])
    gone = sorted(t for t in before if t not in after)
    say(f"  tables whose old columns changed: {changed}; tables dropped: {gone}")
    require(not changed, f"The upgrade changed recorded fields of {changed}")
    require(set(gone) <= {"doc_collab_state", "doc_collab_updates"}, f"Unexpected tables dropped: {gone}")
    passed("every pre-existing column (ids, keys, timestamps, revisions, history, relations, events, receipts, "
           "permissions, file rows) is byte-identical after the upgrade, row by row, in every table")
    check_short_text(work)
    require(work.sql(work.db, activity) == activity_before, "Activity entries changed apart from the short reason")
    lost = work.check_tokens(work.db)
    require(not lost, f"Converted bodies lost text or rows: {lost}")
    work.check_dropped(work.db)
    passed("every body keeps its text (token) in the Markdown of the same row; hashes match; old columns dropped")
    work.report["rows_after"] = {t: n for t, n in work.table_counts(work.db).items() if n}

    final = work.fingerprints(work.db, work.columns(work.db))
    again = {}

    def second():
        text, seconds, rss = work.timed(candidate, work.db, "migrate")
        again.update(text=text, seconds=seconds)
    work.measure("migrate again", second)
    require(not re.search(r": [1-9]\d* converted", again["text"]), "The second migrate converted rows")
    require(work.fingerprints(work.db, work.columns(work.db)) == final,
            "The second migrate changed business data, a derived table, events or notifications")
    passed(f"a second migrate changes nothing in any table ({again['seconds']} s)")
    work.report["upgraded_fingerprints"] = final
    return dict(owner=owner, workspace=workspace, member=member, fixture=fixture, files=files, bulk=bulk, mixed=mixed,
                container=container, storage=storage, dump=dump, archive=archive, sums=sums, before=before,
                before_columns=columns, profile=profile, receipts=receipts)


def mixed_trees(work, api, workspace, bulk, profile):
    """Doc trees that mix Projects (PFI-074 #8), made the way v0.5.4 allowed: a sub-page with no Project under a page of one."""
    made = []
    ws = f"/v1/workspaces/{workspace}"
    for n in range(profile["mixed_trees"]):
        project = bulk.projects[n % len(bulk.projects)]
        root = api("POST", f"{ws}/docs", {"title": f"qa-mixed-root-{n:04d}", "visibility": "WORKSPACE",
                                          "projectId": project, "content": bulk.doc_body("r", n)})["id"]
        child = api("POST", f"{ws}/docs", {"title": f"qa-mixed-child-{n:04d}", "visibility": "WORKSPACE",
                                           "parentId": root, "content": bulk.doc_body("s", n)})["id"]
        grand = api("POST", f"{ws}/docs", {"title": f"qa-mixed-grand-{n:04d}", "visibility": "WORKSPACE",
                                           "parentId": child, "content": bulk.doc_body("g", n)})["id"]
        made.append((root, child, grand, project))
    # v0.5.4 sub-pages with no Project under a Project page: set the Project of the child to none, as old data had it.
    unset = 0
    for root, child, grand, project in made:
        current = work.sql(work.db, f"SELECT project_id FROM penfii.doc_pages WHERE id = '{child}'")
        if current:
            work.sql(work.db, f"UPDATE penfii.doc_pages SET project_id = NULL WHERE id IN ('{child}', '{grand}')")
            unset += 1
    # Every third tree mixes two Projects instead: the child has a Project of its own that is not its parent's.
    two = 0
    for index, (root, child, grand, project) in enumerate(made):
        if index % 3 == 0 and len(bulk.projects) > 1:
            other = [p for p in bulk.projects if p != project][0]
            work.sql(work.db, f"UPDATE penfii.doc_pages SET project_id = '{other}' WHERE id = '{child}'")
            two += 1
    say(f"  mixed trees: {len(made)} trees (root, child, grandchild); {unset} children without a Project, "
        f"{two} of them in another Project")
    return dict(trees=made, no_project=unset, other_project=two)


def seed_receipts(work, workspace, profile):
    """Webhook receipts (penfii.commands, actor_key webhook:<id>): half older than the 7 days, plus other commands."""
    n = profile["receipts"]
    old = n // 2
    work.sql(work.db, f"""
        INSERT INTO penfii.commands (id, workspace_id, actor_key, idempotency_key, command_kind, request_fingerprint,
                                     result_refs, completed_at, created_at)
        SELECT gen_random_uuid(), '{workspace}', 'webhook:' || (g % 20), 'qa-receipt-' || g, 'webhook.post',
               decode(md5(g::text), 'hex'), '[]'::jsonb, now(),
               CASE WHEN g <= {old} THEN now() - interval '8 days' - (g % 100000) * interval '1 second'
                    ELSE now() - interval '1 hour' - (g % 100000) * interval '1 second' END
        FROM generate_series(1, {n}) g""")
    work.sql(work.db, f"""
        INSERT INTO penfii.commands (id, workspace_id, actor_key, idempotency_key, command_kind, request_fingerprint,
                                     result_refs, completed_at, created_at)
        SELECT gen_random_uuid(), '{workspace}', 'user:' || (g % 20), 'qa-old-user-command-' || g, 'ticket.create',
               decode(md5(g::text), 'hex'), '[]'::jsonb, now(), now() - interval '30 days'
        FROM generate_series(1, 1000) g""")
    expired = int(work.sql(work.db, "SELECT count(*) FROM penfii.commands WHERE actor_key LIKE 'webhook:%' "
                                    "AND created_at < now() - interval '7 days'"))
    return dict(webhook_receipts=n, expired=expired, kept=n - expired, other_old_commands=1000)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--pg-port", type=int, required=True)
    parser.add_argument("--pg-user", default="penfii")
    parser.add_argument("--pg-container", required=True, help="Name of the disposable PostgreSQL container (memory sampling)")
    parser.add_argument("--search-port", type=int, required=True)
    parser.add_argument("--profile", choices=sorted(PROFILES), default="smoke")
    parser.add_argument("--seed", type=int, default=20261215)
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--legacy-bin-dir", type=Path, required=True)
    parser.add_argument("--candidate-bin-dir", type=Path, required=True)
    parser.add_argument("--pre-fix-bin-dir", type=Path, help="A build WITHOUT the Ticket read fix: it must fail the reads "
                        "on a restored database that has no planner statistics (the candidate must not)")
    parser.add_argument("--keep-dumps", type=Path, help="Copy the pre-upgrade and the v0.6 dump (custom format) here before cleanup")
    parser.add_argument("--legacy-search", action="store_true", help="Let the v0.5.4 server index into OpenSearch while seeding")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
    with tempfile.TemporaryDirectory(prefix="fu-pfi111-") as directory, ExitStack() as cleanup:
        work = Scale(args, Path(directory), cleanup)
        try:
            state = rehearse(work, args, args.legacy_bin_dir.resolve(), args.candidate_bin_dir.resolve())
        except BaseException:
            for log in sorted(work.scratch.glob("*.log")):
                say(f"--- {log.name} (last lines)")
                lines = [re.sub(r"\x1b\[[0-9;]*m", "", line) for line in log.read_text(errors="replace").splitlines()]
                say("\n".join(line[:300] for line in [x for x in lines if " ERROR " in x or " WARN " in x][-12:]))
            raise
        finally:
            if args.report:
                args.report.write_text(json.dumps(dict(work.report, passes=PASSES), indent=1, default=str))
        from scale_after import after_upgrade
        try:
            after_upgrade(work, args, state, args.legacy_bin_dir.resolve(), args.candidate_bin_dir.resolve(), passed, say)
        except BaseException:
            for log in sorted(work.scratch.glob("*.log")):
                lines = [re.sub(r"\x1b\[[0-9;]*m", "", line) for line in log.read_text(errors="replace").splitlines()]
                bad = [x for x in lines if (" ERROR " in x or " WARN " in x) and "slow statement" not in x][-8:]
                if bad:
                    say(f"--- {log.name}")
                    say("\n".join(line[:400] for line in bad))
            raise
        finally:
            if args.report:
                args.report.write_text(json.dumps(dict(work.report, passes=PASSES), indent=1, default=str))
    say(f"DONE: {len(PASSES)} checks passed")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.SubprocessError, URLError) as error:
        chain, current = [], error
        while current is not None:
            chain.append(str(current)[:600])
            current = current.__context__
        raise SystemExit("FAIL: " + "\n  caused while handling: ".join(chain)) from None
