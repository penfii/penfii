"""The stages of scale.py that follow the upgrade: the upgraded server and search, the receipt sweep, the Doc tree repair,
and the restores (the pre-upgrade backup into v0.5.4, the v0.6 backup into this build, and what must stop a restore)."""

import hashlib
import json
import re
import statistics
import subprocess
import threading
import time

from v054 import check_files, check_markdown_reads, checksum, require, run


def pct(values, q):
    values = sorted(values)
    return round(values[min(len(values) - 1, int(len(values) * q))] * 1000) if values else None


def file_bytes(api, files, work):
    """Every uploaded file read through the API and compared with the hash recorded when it was written.
    A file attached to a message is read through its attachment id, any other by its file id."""
    attachments = dict(line.split("|") for line in work.sql(work.db, "SELECT file_id || '|' || id FROM penfii.message_attachments").splitlines())
    bad = []
    for fid, (sha, size) in files.items():
        path = f"/v1/attachments/{attachments[fid]}/content" if fid in attachments else f"/v1/files/{fid}/content"
        got = api("GET", path, raw=True)
        if hashlib.sha256(got).hexdigest() != sha or len(got) != size:
            bad.append(fid)
    return bad


def sample(work, sql):
    return [line.split("|") for line in work.sql(work.db, sql).splitlines()]


def search_sample(work, api, workspace, count):
    """Words recorded before the upgrade must be found, by kind, after the rebuild; the hit is the row's own object."""
    queries = (
        ("doc", "SELECT k.token, k.key FROM qa_scale.tokens k WHERE k.tbl = 'doc_pages' ORDER BY md5(k.key) LIMIT {n}"),
        # Restricted Docs the author reads: the search must find them for the author (and for nobody else).
        ("doc", "SELECT k.token, k.key FROM qa_scale.tokens k JOIN penfii.doc_pages p ON p.id::text = k.key "
                "WHERE k.tbl = 'doc_pages' AND p.visibility = 'RESTRICTED' AND p.deleted_at IS NULL ORDER BY md5(k.key) LIMIT {n}"),
        ("doc", "SELECT k.token, c.page_id FROM qa_scale.tokens k JOIN penfii.doc_comments c ON c.id::text = k.key "
                "WHERE k.tbl = 'doc_comments' ORDER BY md5(k.key) LIMIT {n}"),
        ("ticket", "SELECT k.token, k.key FROM qa_scale.tokens k WHERE k.tbl = 'tickets' ORDER BY md5(k.key) LIMIT {n}"),
        ("ticket", "SELECT k.token, c.ticket_id FROM qa_scale.tokens k JOIN penfii.ticket_comments c ON c.id::text = k.key "
                   "WHERE k.tbl = 'ticket_comments' ORDER BY md5(k.key) LIMIT {n}"),
        ("message", "SELECT k.token, k.key FROM qa_scale.tokens k JOIN penfii.messages m ON m.id::text = k.key "
                    "WHERE k.tbl = 'messages' AND m.deleted_at IS NULL ORDER BY md5(k.key) LIMIT {n}"),
    )
    misses, asked = [], 0
    for kind, query in queries:
        for token, target in sample(work, query.format(n=count)):
            asked += 1
            result = api("GET", f"/v1/workspaces/{workspace}/search?q={token}&kind={kind}")
            if not any(hit["id"] == target for hit in result["results"]):
                info = work.sql(work.db, f"SELECT to_jsonb(p) - 'content_md' FROM penfii.doc_pages p WHERE id = '{target}'") \
                    if kind == "doc" else ""
                misses.append((kind, token, target, len(result["results"]), [h["id"] for h in result["results"]][:3], info[:300]))
    return asked, misses


def converted_reads(work, api, count):
    """Rows read through the API after the upgrade: Markdown with the recorded word, no legacy rich-text JSON left."""
    bad = []
    rows = sample(work, f"SELECT k.token, k.key FROM qa_scale.tokens k WHERE k.tbl = 'doc_pages' ORDER BY md5(k.key) LIMIT {count}")
    for token, doc in rows:
        page = api("GET", f"/v1/docs/{doc}")
        if token not in (page.get("contentMd") or "") or '"blocks"' in json.dumps(page):
            bad.append(doc)
    rows = sample(work, f"SELECT k.token, k.key FROM qa_scale.tokens k WHERE k.tbl = 'tickets' ORDER BY md5(k.key) LIMIT {count}")
    for token, ticket in rows:
        value = api("GET", f"/v1/tickets/{ticket}")
        if token not in (value.get("descriptionMd") or "") or '"paragraph"' in json.dumps(value):
            bad.append(ticket)
    return bad


def permissions(work, api, member_api, count):
    """A person who was never invited does not read a RESTRICTED Doc; its creator does; a Workspace Doc reads for both."""
    restricted = work.sql(work.db, f"SELECT id FROM penfii.doc_pages WHERE visibility = 'RESTRICTED' AND deleted_at IS NULL "
                                   f"ORDER BY md5(id::text) LIMIT {count}").split()
    open_docs = work.sql(work.db, "SELECT id FROM penfii.doc_pages WHERE visibility = 'WORKSPACE' AND deleted_at IS NULL "
                                  "ORDER BY md5(id::text) LIMIT 5").split()
    for doc in restricted:
        member_api("GET", f"/v1/docs/{doc}", expected=404)
        api("GET", f"/v1/docs/{doc}")
    for doc in open_docs:
        member_api("GET", f"/v1/docs/{doc}")
    return len(restricted), len(open_docs)


def receipts_state(work):
    return json.loads(work.sql(work.db, """
        SELECT jsonb_build_object(
          'webhook_expired', count(*) FILTER (WHERE actor_key LIKE 'webhook:%' AND created_at < now() - interval '7 days'),
          'webhook_kept', count(*) FILTER (WHERE actor_key LIKE 'webhook:%' AND created_at >= now() - interval '7 days'),
          'other', count(*) FILTER (WHERE actor_key NOT LIKE 'webhook:%'))
        FROM penfii.commands"""))


def sweep(work, api, tickets, label, report):
    """Starts from a server that has just started: the sweeper runs 30 s after start. Polls the table and a writer's latency."""
    latencies, stop = [], threading.Event()

    def writer():
        n = 0
        while not stop.is_set():
            n += 1
            start = time.monotonic()
            try:
                api("POST", f"/v1/tickets/{tickets[n % len(tickets)]}/comments", {"bodyMd": f"qa-sweep-writer {label} {n}"})
                latencies.append((start, time.monotonic() - start))
            except RuntimeError as error:
                latencies.append((start, -1))
            stop.wait(0.2)
    thread = threading.Thread(target=writer, daemon=True)
    thread.start()
    begin = time.monotonic()
    first = receipts_state(work)
    series = [(0, first["webhook_expired"])]
    while time.monotonic() - begin < 170:
        time.sleep(1)
        now = receipts_state(work)
        series.append((round(time.monotonic() - begin), now["webhook_expired"]))
        elapsed = time.monotonic() - begin
        moved = any(c < p for (_, c), (_, p) in zip(series[1:], series))
        recent = [c for t, c in series if series[-1][0] - t <= 10]
        if (moved and len(set(recent)) == 1 and elapsed > 35) or (not first["webhook_expired"] and elapsed > 50):
            break
    stop.set()
    thread.join()
    last = receipts_state(work)
    falling = [t for (t, count), (_, prev) in zip(series[1:], series) if count < prev]
    during = [d for t, d in latencies if d >= 0 and falling and begin + falling[0] <= t <= begin + falling[-1] + 1]
    outside = [d for t, d in latencies if d >= 0 and not (falling and begin + falling[0] <= t <= begin + falling[-1] + 1)]
    report[label] = dict(before=first, after=last, seconds_with_deletes=(falling[-1] - falling[0] + 1) if falling else 0,
                         first_delete_at_s=falling[0] if falling else None,
                         writer_errors=sum(1 for _, d in latencies if d < 0),
                         writer_ms=dict(outside_p50=pct(outside, .5), outside_p95=pct(outside, .95), outside_max=pct(outside, 1),
                                        during_p50=pct(during, .5), during_p95=pct(during, .95), during_max=pct(during, 1),
                                        during_n=len(during)))
    return first, last


def tree_repair(work, api, workspace, mixed, report, say):
    expected = int(work.sql(work.db, "SELECT count(*) FROM penfii.doc_pages c JOIN penfii.doc_pages q ON q.id = c.parent_id "
                                     "AND q.deleted_at IS NULL WHERE c.deleted_at IS NULL "
                                     "AND c.project_id IS DISTINCT FROM q.project_id"))
    start = time.monotonic()
    listed = api("GET", f"/v1/workspaces/{workspace}/docs/project-conflicts")["items"]
    seconds = round(time.monotonic() - start, 2)
    require(len(listed) == expected, f"The conflict list has {len(listed)} pages, the data has {expected}")
    by_id = {item["id"]: item for item in listed}
    trees = mixed["trees"]
    no_project = [(child, root) for root, child, grand, project in trees
                  if by_id.get(child) and by_id[child]["projectId"] is None]
    own_project = [(child, root) for root, child, grand, project in trees
                   if by_id.get(child) and by_id[child]["projectId"] is not None]
    require(no_project and own_project, "The synthetic trees lack one of the two conflict kinds")
    snapshot = lambda ids: work.sql(work.db, "SELECT md5(string_agg(concat_ws('|', id, content_md, visibility, revision_no, title), ';' "
                                             f"ORDER BY id::text)) FROM penfii.doc_pages WHERE id IN ({','.join(repr(i) for i in ids)})")
    guarded = work.sql(work.db, "SELECT md5(string_agg(to_jsonb(p)::text, ';' ORDER BY to_jsonb(p)::text)) FROM penfii.doc_page_participants p")
    versions = work.sql(work.db, "SELECT count(*) || ':' || md5(string_agg(page_id::text || version_no, '' ORDER BY page_id::text, version_no)) "
                                 "FROM penfii.doc_versions")
    adopt_child, adopt_parent = no_project[0]
    detach_child, detach_parent = own_project[0]
    below = int(work.sql(work.db, f"WITH RECURSIVE d AS (SELECT id FROM penfii.doc_pages WHERE parent_id = '{adopt_child}' UNION ALL "
                                  f"SELECT p.id FROM penfii.doc_pages p JOIN d ON p.parent_id = d.id) SELECT count(*) FROM d"))
    contents = snapshot([adopt_child, detach_child])
    # A page that has a Project of its own is never moved to another Project by "adopt".
    refused = api("POST", f"/v1/docs/{detach_child}/project-conflict-repair",
                  {"parentId": detach_parent, "action": "ADOPT_PARENT_PROJECT"}, expected=422)
    # A stale parent is refused and changes nothing.
    stale = api("POST", f"/v1/docs/{adopt_child}/project-conflict-repair",
                {"parentId": detach_parent, "action": "ADOPT_PARENT_PROJECT"}, expected=409)
    api("POST", f"/v1/docs/{adopt_child}/project-conflict-repair", {"parentId": adopt_parent, "action": "ADOPT_PARENT_PROJECT"})
    api("POST", f"/v1/docs/{detach_child}/project-conflict-repair", {"parentId": detach_parent, "action": "DETACH"})
    again = api("POST", f"/v1/docs/{adopt_child}/project-conflict-repair",
                {"parentId": adopt_parent, "action": "ADOPT_PARENT_PROJECT"}, expected=409)
    adopted = work.sql(work.db, f"SELECT count(*) FROM penfii.doc_pages d JOIN penfii.doc_pages r ON r.id = '{adopt_parent}' "
                                f"WHERE d.id = '{adopt_child}' AND d.project_id IS NOT DISTINCT FROM r.project_id AND d.parent_id = r.id")
    detached = work.sql(work.db, f"SELECT count(*) FROM penfii.doc_pages WHERE id = '{detach_child}' AND parent_id IS NULL "
                                 f"AND project_id IS NOT NULL")
    require(adopted == "1" and detached == "1", "The repairs did not give the expected tree")
    sub = work.sql(work.db, f"WITH RECURSIVE d AS (SELECT id FROM penfii.doc_pages WHERE parent_id = '{adopt_child}' UNION ALL "
                            f"SELECT p.id FROM penfii.doc_pages p JOIN d ON p.parent_id = d.id) "
                            f"SELECT count(*) FROM d JOIN penfii.doc_pages p ON p.id = d.id JOIN penfii.doc_pages r ON r.id = '{adopt_parent}' "
                            f"WHERE p.project_id IS NOT DISTINCT FROM r.project_id")
    require(int(sub) == below, f"The pages below the adopted page did not follow it ({sub} of {below})")
    require(snapshot([adopt_child, detach_child]) == contents, "A repair changed a page's text, title, revision or sharing")
    require(work.sql(work.db, "SELECT md5(string_agg(to_jsonb(p)::text, ';' ORDER BY to_jsonb(p)::text)) FROM penfii.doc_page_participants p") == guarded, "A repair changed the invited people")
    require(work.sql(work.db, "SELECT count(*) || ':' || md5(string_agg(page_id::text || version_no, '' ORDER BY page_id::text, version_no)) "
                              "FROM penfii.doc_versions") == versions, "A repair changed the version history")
    remaining = len(api("GET", f"/v1/workspaces/{workspace}/docs/project-conflicts")["items"])
    report["tree_repair"] = dict(conflicts_listed=len(listed), list_seconds=seconds, trees=len(trees), no_project=len(no_project),
                                 own_project=len(own_project), pages_below_adopted=below, remaining_after_two_repairs=remaining,
                                 refused_adopt_with_own_project=refused.get("code"), refused_stale_parent=stale.get("code"),
                                 repeat_refused=again.get("code"))
    say(f"  doc tree repair: {report['tree_repair']}")
    return report["tree_repair"]


def backup_as(work, container, label):
    """A paused backup under its own names: the PostgreSQL dump (restore-check.sh) and the file store archive."""
    from v054 import BASE_ENV, TAR_IMAGE
    dump = work.scratch / f"{label}.dump"
    start = time.monotonic()
    run("bash", work.root_script, env=dict(
        work.pg, PG_EXEC="env", PGSUPERUSER=work.pg_user, SOURCE_DB=work.db, SCRATCH_DB=work.db + "_restore_check_" + label,
        PENFII_DB_RUNTIME_USER=work.app_role, DUMP_FILE=str(dump)), stdout=subprocess.DEVNULL)
    archive = work.scratch / f"{label}-files.tar.gz"
    work.sql  # (the container is stopped for the archive, as restore-rehearsal.sh does)
    from v054 import output
    output("docker", "stop", container)
    with archive.open("wb") as dest:
        run("docker", "run", "--rm", "--network", "none", "--volumes-from", f"{container}:ro",
            "--entrypoint", "tar", TAR_IMAGE, "-czf", "-", "-C", "/data", ".", stdout=dest)
    storage = work.start_storage(container)
    return dump, archive, {p: checksum(p) for p in (dump, archive)}, storage, round(time.monotonic() - start, 1)


def after_upgrade(work, args, st, legacy, candidate, passed, say):
    from pathlib import Path
    work.root_script = Path(__file__).resolve().parents[2] / "docker/scripts/restore-check.sh"
    report = work.report
    workspace, files, fixture = st["workspace"], st["files"], st["fixture"]
    before_receipts = receipts_state(work)
    report["receipts_before_start"] = before_receipts
    tickets = work.sql(work.db, "SELECT id FROM penfii.tickets WHERE trashed_at IS NULL ORDER BY md5(id::text) LIMIT 200").split()

    # ---- receipt sweep: the sweeper runs 30 s after each start, 100,000 expired receipts per pass -----------------
    expired_before = before_receipts["webhook_expired"]
    with work.server(candidate, work.db, st["storage"], "upgraded-sweep1"):
        api = work.login(work.owner_email)
        sweep(work, api, tickets, "receipt_sweep_pass_1", report)
    pass1 = report["receipt_sweep_pass_1"]
    require(pass1["after"]["webhook_kept"] == before_receipts["webhook_kept"] and pass1["after"]["other"] >= before_receipts["other"],
            "The sweep touched receipts that were not expired or commands that are not webhook receipts")
    require(pass1["after"]["webhook_expired"] == max(0, expired_before - 100_000),
            f"One sweep pass should remove up to 100,000 expired receipts: {pass1['after']} of {expired_before}")
    passed(f"receipt sweep, first pass: {expired_before} expired -> {pass1['after']['webhook_expired']}; only expired webhook "
           f"receipts removed; {pass1['seconds_with_deletes']} s of deletes; the ticket-comment writer alongside: {pass1['writer_ms']}")

    # ---- the upgraded server: start, reads, files, permissions, rebuild, search, tree repair --------------------
    started = time.monotonic()
    with work.server(candidate, work.db, st["storage"], "upgraded"):
        report["upgraded_ready_seconds"] = round(time.monotonic() - started, 1)
        api = work.login(work.owner_email)
        member_api = work.login(work.member_email)
        # This start's own sweep (the second pass when more than 100,000 were expired) runs while the checks below do.
        sweep(work, api, tickets, "receipt_sweep_pass_2", report)
        require(report["receipt_sweep_pass_2"]["after"]["webhook_expired"] == 0
                and report["receipt_sweep_pass_2"]["after"]["webhook_kept"] == before_receipts["webhook_kept"],
                "After the second pass expired receipts remain or kept ones changed")
        passed(f"receipt sweep, second pass after a restart: {report['receipt_sweep_pass_2']['before']['webhook_expired']} -> 0, "
               f"kept receipts unchanged ({report['receipt_sweep_pass_2']['seconds_with_deletes']} s of deletes)")
        check_files(work, work.db, api, fixture)
        check_markdown_reads(api, fixture)
        bad = converted_reads(work, api, 40)
        require(not bad, f"Converted bodies read back without their text or with legacy JSON: {bad[:5]}")
        t = time.monotonic()
        require(not file_bytes(api, files, work), "Some uploaded file's bytes differ after the upgrade")
        report["files_checked"] = dict(count=len(files), bytes=sum(size for _, size in files.values()),
                                       seconds=round(time.monotonic() - t, 1))
        restricted, open_docs = permissions(work, api, member_api, 25)
        passed(f"upgraded core-api ready in {report['upgraded_ready_seconds']} s; Markdown reads; all {len(files)} files "
               f"byte-identical by SHA-256; {restricted} restricted Docs refused to an uninvited member, readable by their author")

        def reindex():
            report["search_reindex"] = work.cli(candidate, work.db, "search-reindex")[-400:]
            time.sleep(1)
        work.measure("search-reindex", reindex)
        status = work.cli(candidate, work.db, "search-status")
        require("phase=" in status and "dead deliveries:" not in status, f"Search is not ready:\n{status}")
        report["search_status"] = status[-600:]
        asked, misses = search_sample(work, api, workspace, 12)
        require(not misses, f"Search missed {len(misses)} of {asked} recorded words after the rebuild: {misses[:5]}")
        passed(f"search rebuilt from the converted Markdown; {asked} recorded words found by kind")
        tree_repair(work, api, workspace, st["mixed"], report, say)
        passed("mixed-Project Doc trees: listed exactly as the data has them; adopt and detach repair one page each, the pages below "
               "follow, text/title/revision/sharing/participants/versions unchanged, a stale or repeated repair is refused")
    with work.server(candidate, work.db, st["storage"], "upgraded-sweep3"):
        api = work.login(work.owner_email)
        sweep(work, api, tickets, "receipt_sweep_pass_3_idempotent", report)
    last = report["receipt_sweep_pass_3_idempotent"]
    require(last["before"]["webhook_kept"] == last["after"]["webhook_kept"] and last["after"]["webhook_expired"] == 0,
            "A further pass is not a no-op")
    passed("receipt sweep, another start: nothing left to remove, nothing else changes")

    # ---- the v0.6 backup and the restores --------------------------------------------------------------------
    live = work.fingerprints(work.db, work.columns(work.db))
    dump6, archive6, sums6, storage6, seconds6 = backup_as(work, st["container"], "v06")
    report["backup_v06"] = dict(seconds=seconds6, dump_bytes=dump6.stat().st_size, files_bytes=archive6.stat().st_size)
    passed(f"backup of the upgraded (v0.6) database and file store ({seconds6} s)")
    if args.keep_dumps:
        import shutil
        args.keep_dumps.mkdir(parents=True, exist_ok=True)
        shutil.copy(dump6, args.keep_dumps / "v06.dump")
        shutil.copy(st["dump"], args.keep_dumps / "pre-upgrade.dump")
        say(f"  dumps kept in {args.keep_dumps}")

    # R1: the pre-upgrade backup goes back into v0.5.4.
    r1 = work.db + "_r1"
    t = time.monotonic()
    work.restore_db(legacy, r1, st["dump"])
    report["restore_pre_upgrade_db_seconds"] = round(time.monotonic() - t, 1)
    require(all(checksum(p) == sha for p, sha in st["sums"].items()), "The pre-upgrade backup changed on disk")
    shape = work.sans_bodies(st["before_columns"])
    require(work.fingerprints(r1, shape) == st["before"], "The restored pre-upgrade database differs from the data that was backed up")
    _, storage_r1 = work.storage("r1", st["archive"])
    with work.server(legacy, r1, storage_r1, "restored-v054", search=False):
        api = work.login(work.owner_email)
        check_files(work, r1, api, fixture)
        bad = file_bytes(api, files, work)
        require(not bad, f"{len(bad)} files differ after the restore into v0.5.4")
        restricted = work.sql(r1, "SELECT id FROM penfii.doc_pages WHERE visibility = 'RESTRICTED' LIMIT 5").split()
        member_api = work.login(work.member_email)
        for doc in restricted:
            member_api("GET", f"/v1/docs/{doc}", expected=404)
    passed("the pre-upgrade backup restores into v0.5.4: every row identical to what was backed up, every file byte-identical, "
           "and v0.5.4 starts and enforces access")
    # R2: the v0.6 backup goes into this build; the file store comes from the same backup set.
    r2 = work.db + "_r2"
    t = time.monotonic()
    work.restore_db(candidate, r2, dump6)
    report["restore_v06_db_seconds"] = round(time.monotonic() - t, 1)
    out, seconds, _ = work.timed(candidate, r2, "migrate")
    require("schema is current" in out, f"migrate on the restored database: {out[-300:]}")
    require(work.fingerprints(r2, work.columns(work.db)) == live, "The restored v0.6 database differs from the one backed up")
    passed(f"the v0.6 backup restores into this build: every table identical to the backed-up database; migrate on it is a no-op ({seconds} s)")
    work.remove_search_data()
    _, storage_r2 = work.storage("r2", archive6)
    r2_work_db = work.db
    work.db = r2
    try:
        with work.server(candidate, r2, storage_r2, "restored-v06"):
            api = work.login(work.owner_email)
            member_api = work.login(work.member_email)
            check_files(work, r2, api, fixture)
            report["restore_v06_planner_statistics_rows"] = int(work.sql(r2, "SELECT count(*) FROM pg_stats WHERE schemaname = 'penfii'"))
            check_markdown_reads(api, fixture)
            require(not file_bytes(api, files, work), "Files differ after the v0.6 restore")
            permissions(work, api, member_api, 15)
            t = time.monotonic()
            work.cli(candidate, r2, "search-reindex")
            report["restore_v06_reindex_seconds"] = round(time.monotonic() - t, 1)
            asked, misses = search_sample(work, api, workspace, 8)
            require(not misses, f"Search after the restore missed {misses[:5]}")
            ticket = tickets[0]
            api("POST", f"/v1/tickets/{ticket}/comments", {"bodyMd": "qa-after-restore write"})
            seen = api("GET", f"/v1/tickets/{ticket}/comments")
            require("qa-after-restore write" in json.dumps(seen), "A write after the restore is not readable")
    finally:
        work.db = r2_work_db
    passed(f"the restored v0.6 system starts, reads and writes; all files byte-identical; search rebuilt ({report['restore_v06_reindex_seconds']} s) and finds {asked} recorded words")

    # An older build on the newer schema is not a rollback (no schema downgrade): what does v0.5.4 do with the v0.6 database?
    probe = {}
    try:
        with work.server(legacy, r2, storage_r2, "v054-on-v06", search=False):
            probe["ready"] = True
            api = work.login(work.owner_email)
            for label, path in (("doc read", f"/v1/docs/{fixture.page}"), ("ticket read", f"/v1/tickets/{fixture.ticket}")):
                try:
                    api("GET", path)
                    probe[label] = "200"
                except RuntimeError as error:
                    probe[label] = str(error)[:120]
    except RuntimeError as error:
        probe["ready"] = False
        probe["refused"] = str(error)[:200]
    report["v054_on_v06_schema"] = probe
    say(f"  v0.5.4 on the v0.6 database: {probe}")

    # What must stop a restore: a file archive that does not match its checksum, and a database restored without its files.
    tampered = work.scratch / "tampered.tar.gz"
    tampered.write_bytes(archive6.read_bytes()[:-512] + b"\0" * 512)
    require(checksum(tampered) != sums6[archive6], "A damaged archive has the recorded checksum")
    _, empty = work.storage("r3")
    with work.server(candidate, r2, empty, "restored-without-files"):
        api = work.login(work.owner_email)
        api("GET", f"/v1/docs/{fixture.page}")
        failures = 0
        for fid in list(files)[:5]:
            try:
                api("GET", f"/v1/files/{fid}/content", raw=True)
            except RuntimeError:
                failures += 1
        require(failures == 5, "Files are served although the object store was restored empty")
    report["stop_conditions"] = dict(damaged_archive_checksum_differs=True, database_without_files="reads work, every file download fails")
    passed("stop conditions: a damaged archive fails its checksum; a database restored without its file store starts but serves no file")

    # The comparison can fail: a single changed timestamp in a restored copy is seen.
    work.sql(r2, "UPDATE penfii.tickets SET created_at = created_at + interval '1 second' "
                 "WHERE ctid = (SELECT ctid FROM penfii.tickets LIMIT 1)")
    require(work.fingerprints(r2, {"tickets": work.columns(work.db)["tickets"]})["tickets"] != live["tickets"],
            "The fingerprint did not see a changed timestamp")
    passed("negative check: the row fingerprints see one changed timestamp in one row")
    failure_scenarios(work, st, legacy, candidate, report, passed, say)
    statsless_reads(work, st, dump6, archive6, candidate, args.pre_fix_bin_dir.resolve() if args.pre_fix_bin_dir else None, report, passed, say)


def failure_scenarios(work, st, legacy, candidate, report, passed, say):
    """The conversion at scale when it cannot finish (a body that is not valid) and when it is killed in the middle: nothing is
    dropped, nothing is lost, the same `migrate` finishes it after the cause is gone, and short texts are escaped once."""
    import re
    import signal
    from v054 import check_short_text
    shape = work.sans_bodies(st["before_columns"])

    def restored(label):
        db = work.db + label
        work.restore_db(legacy, db, st["dump"])
        return db

    def finish(db, label, first_table="doc_pages"):
        out, seconds, _ = work.timed(candidate, db, "migrate")
        require((first_table is None or re.search(rf"{first_table}: [1-9]\d* converted", out)) and "old JSON body columns are dropped" in out,
                f"{label}: the fixed database did not finish its conversion:\n{out[-800:]}")
        work.check_dropped(db)
        main = work.db
        work.db = db
        try:
            check_short_text(work)
            lost = work.check_tokens(db)
        finally:
            work.db = main
        require(not lost, f"{label}: converted bodies lost text: {lost}")
        now = work.columns(db)
        require(work.fingerprints(db, {t: [c for c in cs if c in now.get(t, [])] for t, cs in shape.items()}) == st["before"],
                f"{label}: the finished database differs from the pre-upgrade data in a recorded field")
        done = work.fingerprints(db, work.columns(db))
        again, again_seconds, _ = work.timed(candidate, db, "migrate")
        require(not re.search(r": [1-9]\d* converted", again) and work.fingerprints(db, work.columns(db)) == done,
                f"{label}: a further migrate changed something")
        return seconds, again_seconds, out

    # 1. A Doc body and a Ticket description that cannot be converted.
    bad = restored("_bad")
    doc = work.sql(bad, "SELECT id FROM penfii.doc_pages WHERE content IS NOT NULL ORDER BY id LIMIT 1")
    ticket = work.sql(bad, "SELECT id FROM penfii.tickets WHERE description IS NOT NULL ORDER BY id LIMIT 1")
    good_doc = work.sql(bad, f"SELECT content::text FROM penfii.doc_pages WHERE id = '{doc}'")
    good_ticket = work.sql(bad, f"SELECT description::text FROM penfii.tickets WHERE id = '{ticket}'")
    broken = '{"qa-invalid-legacy-body":true}'
    work.sql(bad, f"UPDATE penfii.doc_pages SET content = '{broken}'::jsonb WHERE id = '{doc}'")
    work.sql(bad, f"UPDATE penfii.tickets SET description = '{broken}'::jsonb WHERE id = '{ticket}'")
    started = time.monotonic()
    failure = subprocess.run([candidate / "admin-cli", "migrate"], env=work.env(bad), stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True)
    failed_seconds = round(time.monotonic() - started, 1)
    require(failure.returncode != 0 and re.search(rf"doc_pages\s+{doc}", failure.stdout)
            and re.search(rf"tickets\s+{ticket}", failure.stdout),
            f"migrate did not report both corrupted rows and stop:\n{failure.stdout[-1200:]}")
    left = work.legacy_schema(bad)
    require(left["jsonColumns"] > 0 and left["collabTables"] == 2, f"A failed conversion dropped part of the old schema: {left}")
    kept = work.sql(bad, f"SELECT (SELECT content_md IS NULL AND content = '{broken}'::jsonb FROM penfii.doc_pages WHERE id = '{doc}'), "
                         f"(SELECT description_md IS NULL AND description = '{broken}'::jsonb FROM penfii.tickets WHERE id = '{ticket}')")
    require(kept == "t|t", f"The corrupted originals were changed: {kept}")
    converted = int(work.sql(bad, "SELECT count(*) FROM penfii.messages WHERE body_md IS NOT NULL"))
    startup = subprocess.run([candidate / "core-api"], env=work.env(bad, st["storage"]), stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, timeout=60)
    require(startup.returncode != 0 and "not converted to Markdown yet" in startup.stdout,
            f"core-api did not refuse the partial migration:\n{startup.stdout[-600:]}")
    work.sql(bad, f"UPDATE penfii.doc_pages SET content = $qa${good_doc}$qa$::jsonb WHERE id = '{doc}'")
    work.sql(bad, f"UPDATE penfii.tickets SET description = $qa${good_ticket}$qa$::jsonb WHERE id = '{ticket}'")
    seconds, again, _ = finish(bad, "corrupted rows")
    report["failed_conversion"] = dict(seconds_to_fail=failed_seconds, messages_converted_before_stop=converted,
                                       finishing_migrate_seconds=seconds, further_migrate_seconds=again)
    passed(f"conversion at scale with two corrupted bodies: both listed, stopped in {failed_seconds} s, nothing dropped, originals untouched, "
           f"core-api refuses to start; after the fix the same migrate finishes ({seconds} s) with every recorded field, text and short text "
           f"as in the successful upgrade, and a further migrate is a no-op")

    # 2. The same migrate killed (SIGKILL) while it converts. Only where the conversion lasts long enough to be hit.
    if int(work.sql(work.db, "SELECT count(*) FROM penfii.messages")) < 10000:
        say("  kill scenario skipped: this profile converts in under a second (it runs in mid and full)")
        return
    killed = restored("_killed")
    process = subprocess.Popen([candidate / "admin-cli", "migrate"], env=work.env(killed), stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL)
    wait_until = time.monotonic() + 120
    while time.monotonic() < wait_until and process.poll() is None:
        try:
            if int(work.sql(killed, "SELECT count(*) FROM penfii.messages WHERE body_md IS NOT NULL")) > 1000:
                break
        except (RuntimeError, subprocess.SubprocessError, ValueError):
            pass
        time.sleep(0.2)
    require(process.poll() is None, "migrate ended before it could be killed in the middle of the conversion")
    process.send_signal(signal.SIGKILL)
    process.wait()
    partial = int(work.sql(killed, "SELECT count(*) FROM penfii.messages WHERE body_md IS NOT NULL"))
    total = int(work.sql(killed, "SELECT count(*) FROM penfii.messages"))
    left = work.legacy_schema(killed)
    require(left["jsonColumns"] > 0 and partial < total, f"The kill came too late or too early: {partial} of {total}, {left}")
    seconds, again, out = finish(killed, "killed migrate", first_table=None)
    resumed = int(re.search(r"messages: (\d+) converted", out).group(1))
    require(partial + resumed == total, f"The resumed migrate did not convert exactly the rest: {partial} + {resumed} != {total}")
    report["killed_conversion"] = dict(messages_converted_when_killed=partial, messages_total=total, messages_converted_by_the_resume=resumed,
                                       finishing_migrate_seconds=seconds, further_migrate_seconds=again)
    passed(f"conversion at scale killed with SIGKILL at {partial} of {total} messages: the old columns are still there; the next migrate "
           f"resumes and converts exactly the remaining {resumed} messages ({seconds} s) with every recorded field, text and short text as in the successful upgrade; a further one is a no-op")


def statsless_reads(work, st, dump6, archive6, candidate, before_fix, report, passed, say):
    """A restored database has no planner statistics until ANALYZE or autovacuum has run (PFI-111, the case that made the first
    Ticket reads answer 500 at 20,000 Tickets). Autovacuum is switched off in the test cluster for this stage so the state is
    the same on every run. The restored copy gets 500 BLOCKS dependencies (the seeded data has none), then the reads run
    before and after ANALYZE with the build under test and, when given, the build without the fix (it must fail the first
    read: that is the reproduction)."""
    fixture = st["fixture"]
    out = report.setdefault("statsless_reads", {})
    work.sql("postgres", "ALTER SYSTEM SET autovacuum = off")
    work.sql("postgres", "SELECT pg_reload_conf()")
    try:
        db = work.db + "_nostats"
        work.restore_db(candidate, db, dump6, analyze=False)
        statistics = int(work.sql(db, "SELECT count(*) FROM pg_stats WHERE schemaname = 'penfii' "
                                      "AND tablename IN ('tickets', 'ticket_dependencies', 'workflow_statuses')"))
        require(statistics == 0, f"The restored database already has planner statistics ({statistics} rows)")
        owner = work.sql(db, "SELECT id FROM penfii.users ORDER BY id LIMIT 1")
        work.sql(db, f"""
            INSERT INTO penfii.ticket_dependencies (id, workspace_id, project_id, predecessor_id, successor_id, created_by, kind)
            SELECT gen_random_uuid(), p.workspace_id, p.project_id, p.id, s.id, '{owner}', 'BLOCKS'
            FROM (SELECT t.*, row_number() OVER (PARTITION BY project_id ORDER BY md5(id::text)) AS rn FROM penfii.tickets t
                  WHERE trashed_at IS NULL AND purged_at IS NULL AND archived_at IS NULL) p
            JOIN (SELECT t.id, project_id, row_number() OVER (PARTITION BY project_id ORDER BY md5(id::text)) AS rn FROM penfii.tickets t
                  WHERE trashed_at IS NULL AND purged_at IS NULL AND archived_at IS NULL) s
              ON s.project_id = p.project_id AND s.rn = p.rn + 1
            WHERE p.rn % 2 = 1 AND p.rn <= 80""")
        edges = int(work.sql(db, "SELECT count(*) FROM penfii.ticket_dependencies"))
        require(edges >= 20, f"Too few dependencies were made: {edges}")
        in_edges = work.sql(db, "SELECT successor_id FROM penfii.ticket_dependencies ORDER BY id LIMIT 8").split()
        blockers = work.sql(db, "SELECT predecessor_id FROM penfii.ticket_dependencies ORDER BY id LIMIT 4").split()
        others = work.sql(db, "SELECT id FROM penfii.tickets WHERE trashed_at IS NULL AND id NOT IN "
                              "(SELECT successor_id FROM penfii.ticket_dependencies UNION SELECT predecessor_id FROM penfii.ticket_dependencies) "
                              "ORDER BY md5(id::text) LIMIT 8").split()
        project = work.sql(db, f"SELECT project_id FROM penfii.tickets WHERE id = '{in_edges[0]}'")
        out["setup"] = dict(dependencies=edges, tickets=int(work.sql(db, "SELECT count(*) FROM penfii.tickets")),
                            statistics_rows_before=statistics, autovacuum="off for this stage")
        say(f"  restored without ANALYZE: {edges} dependencies, no statistics for tickets / ticket_dependencies")
        _, storage = work.storage("nostats", archive6)
        paths = ([f"/v1/tickets/{t}" for t in (*in_edges, *blockers, *others, fixture.ticket)]
                 + [f"/v1/tickets/{t}/dependencies" for t in (*in_edges[:3], *blockers[:2])]
                 + [f"/v1/projects/{project}/tickets", f"/v1/docs/{fixture.page}", f"/v1/tickets/{fixture.ticket}/comments",
                    f"/v1/conversations/{fixture.channel}/messages"])
        results = {}

        def sweep_reads(binary, label, phase, only_first=False):
            timings, bodies = [], {}
            with work.server(binary, db, storage, f"{label}-{phase}", search=False):
                api = work.login(work.owner_email)
                for path in (paths[:1] if only_first else paths):
                    t = time.monotonic()
                    try:
                        body = api("GET", path)
                        status = 200
                    except RuntimeError as error:
                        body, status = None, int(re.search(r"HTTP (\d+)", str(error)).group(1)) if re.search(r"HTTP (\d+)", str(error)) else 0
                    timings.append((path, status, round((time.monotonic() - t) * 1000)))
                    bodies[path] = body
            ms = sorted(m for _, s, m in timings if s == 200)
            summary = dict(reads=len(timings), ok=sum(1 for _, s, _ in timings if s == 200),
                           statuses=sorted({s for _, s, _ in timings}), p50_ms=ms[len(ms) // 2] if ms else None,
                           max_ms=max(m for _, _, m in timings))
            out.setdefault(label, {})[phase] = summary
            return summary, bodies

        if before_fix:
            summary, _ = sweep_reads(before_fix, "build_without_fix", "no_statistics", only_first=True)
            require(summary["ok"] == 0 and 500 in summary["statuses"],
                    f"The build without the fix did not fail the first Ticket read on a database without statistics: {summary}")
            say(f"  build without the fix, no statistics: {summary}")
        summary, bodies_nostats = sweep_reads(candidate, "candidate", "no_statistics")
        require(summary["ok"] == summary["reads"], f"The build under test failed reads on a database without statistics: {summary}")
        require(summary["max_ms"] < 10_000, f"A read took {summary['max_ms']} ms on a database without statistics")
        say(f"  candidate, no statistics: {summary}")
        t = time.monotonic()
        work.sql(db, "ANALYZE")
        out["analyze_seconds"] = round(time.monotonic() - t, 1)
        summary, bodies_analyzed = sweep_reads(candidate, "candidate", "after_analyze")
        require(summary["ok"] == summary["reads"], f"The build under test failed reads after ANALYZE: {summary}")
        say(f"  candidate, after ANALYZE: {summary}")
        if before_fix:
            summary, bodies_old = sweep_reads(before_fix, "build_without_fix", "after_analyze")
            require(summary["ok"] == summary["reads"], f"The build without the fix failed reads after ANALYZE: {summary}")
            differing = [p for p in paths if bodies_old[p] != bodies_analyzed[p]]
            require(not differing, f"The answers of the fixed and the unfixed build differ for {differing[:3]}")
            out["answers_identical_to_the_build_without_the_fix"] = len(paths)
        differing = [p for p in paths if bodies_nostats[p] != bodies_analyzed[p]]
        require(not differing, f"An answer without statistics differs from the answer after ANALYZE for {differing[:3]}")
        blocked = [b for p, b in bodies_analyzed.items() if p.startswith("/v1/tickets/") and isinstance(b, dict)
                   and (b.get("dependencies") or {}).get("blockedBy")]
        require(blocked, "No Ticket answer carried a dependency summary: the reads did not exercise the dependency query")
        out["tickets_with_dependency_summary"] = len(blocked)
        passed(f"Ticket and other reads on a restored database without planner statistics ({out['setup']['tickets']} Tickets, "
               f"{edges} dependencies): " + ("the build without the fix fails the first Ticket read (500); " if before_fix else "")
               + f"the build under test answers all {len(paths)} reads with 200 (max {out['candidate']['no_statistics']['max_ms']} ms) "
               f"and the same answers after ANALYZE ({out['candidate']['after_analyze']['max_ms']} ms max, ANALYZE {out['analyze_seconds']} s)")
    finally:
        work.sql("postgres", "ALTER SYSTEM RESET autovacuum")
        work.sql("postgres", "SELECT pg_reload_conf()")
