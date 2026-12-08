#!/usr/bin/env python3
"""Checks, judges and compares the container scans of `docker/scripts/supply-chain.sh scan`. It reads and writes files
only: it runs no scanner and publishes nothing.

  scan-report.py expected [--root DIR]       the unique images of the install Compose file (FILE, default
                [--install FILE]             DIR/docker/install/compose.yaml; rendered with DIR/docker/.env.example;
                                             DIR defaults to this checkout), one `NAME KIND REF` per line; KIND is
                                             `built` (DIR/docker/compose.yaml builds it) or `external`
  scan-report.py verify OUTDIR               checks the scan of every target in OUTDIR/targets.txt and writes
                                             OUTDIR/scan-manifest.json and OUTDIR/scan-summary.txt. Exit 1 when the
                                             scan failed: a required image not scanned or scanned twice, a scanner
                                             error, a missing or broken report, a report of another image or
                                             platform, targets scanned with different databases
  scan-report.py policy OUTDIR POLICY        judges the findings of a verified scan by POLICY (docker/scan-policy.toml)
                [--today YYYY-MM-DD]         into OUTDIR/policy.json and OUTDIR/policy.txt, next to the untouched
                                             Grype reports. Exit 1 only when the policy is enforced and a finding
                                             blocks; exit 2 when the scan failed or the policy file is invalid
  scan-report.py diff OLD NEW [--out DIR]    findings that are new in NEW, gone since OLD, or changed (severity or fix);
                                             OLD and NEW are scan directories or downloaded release assets
  scan-report.py release-targets DIR         the IMAGE_<NAME>=REF lines that rescan a release: from the release's
                [--notes FILE]               scan manifest (DIR/sbom-scan-manifest.json), else the digests of its notes

Run from anywhere; paths are taken as given.
"""
import argparse, datetime, json, os, re, subprocess, sys, tomllib

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SEVERITIES = ["Critical", "High", "Medium", "Low", "Negligible", "Unknown"]
DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
REF = re.compile(r"^[a-z0-9][A-Za-z0-9._/:-]*(@sha256:[0-9a-f]{64})?$")
PLATFORM = "linux/amd64"


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write(path, text):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def env_name(name):
    return "IMAGE_" + re.sub(r"[^A-Za-z0-9]", "_", name).upper()


def repository(ref):
    """`ghcr.io/penfii/core-api:1.0` -> ghcr.io/penfii/core-api; a registry port is not a tag."""
    repo = ref.split("@", 1)[0]
    head, sep, tail = repo.rpartition(":")
    return head if sep and "/" not in tail else repo


def image_name(ref):
    """`ghcr.io/penfii/core-api:1.0` -> core-api, `pgsty/silo@sha256:..` -> silo."""
    repo = ref.split("@", 1)[0]
    last = repo.rsplit("/", 1)[-1]
    return last.split(":", 1)[0]


# ---------------------------------------------------------------------------------------------------------- expected
def expected_images(install, source):
    """Unique images of the rendered install Compose file: [(name, kind, ref)]. A service that the source Compose
    file builds is `built`; every other image is `external`. Two refs with one name is an error (one name, one
    image to scan)."""
    built, seen = set(), {}
    for svc_name, svc in install["services"].items():
        if "build" in source["services"].get(svc_name, {}):
            built.add(svc["image"])
    for svc in install["services"].values():
        ref = svc["image"]
        name = image_name(ref)
        if seen.setdefault(name, ref) != ref:
            raise SystemExit(f"error: two images named {name}: {seen[name]} and {ref}")
    return [(n, "built" if r in built else "external", r) for n, r in sorted(seen.items())]


def render(root, path):
    out = subprocess.run(["docker", "compose", "--env-file", os.path.join(root, "docker/.env.example"), "-f",
                          os.path.join(root, path), "config", "--format", "json"],
                         check=True, capture_output=True, text=True, cwd=root).stdout
    return json.loads(out)


def cmd_expected(a):
    install = render(a.root, a.install or "docker/install/compose.yaml")
    source = render(a.root, "docker/compose.yaml")
    for name, kind, ref in expected_images(install, source):
        print(name, kind, ref)


# ------------------------------------------------------------------------------------------------------------ verify
def read_targets(out):
    """OUTDIR/targets.txt: `NAME KIND REF` per line, written by supply-chain.sh, plus `expected NAME KIND REF` lines
    for what the Compose file needs."""
    targets, expected = [], []
    with open(os.path.join(out, "targets.txt"), encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if not parts:
                continue
            if parts[0] == "expected":
                expected.append(tuple(parts[1:4]))
            else:
                targets.append(tuple(parts[:3]))
    return targets, expected


def counts(matches):
    """{severity: [findings, with a fix]} over unique (vulnerability, package, version) findings."""
    seen, sev = set(), {}
    for m in matches:
        v, a = m["vulnerability"], m["artifact"]
        key = (v["id"], a["name"], a["version"], a.get("type"))
        if key in seen:
            continue
        seen.add(key)
        t = sev.setdefault(v.get("severity") or "Unknown", [0, 0])
        t[0] += 1
        t[1] += (v.get("fix") or {}).get("state") == "fixed"
    return sev


def check_target(out, name, kind, ref):
    """One target's record and the reasons its scan cannot be trusted (empty when it can)."""
    rec = {"name": name, "kind": kind, "ref": ref, "pinned": "@sha256:" in ref, "problems": []}
    p = rec["problems"]
    path = lambda suffix: os.path.join(out, name + suffix)
    try:
        image = load_json(path(".image.json"))[0]
    except (OSError, ValueError, IndexError, KeyError):
        p.append("image not available (not built or not pulled)")
        return rec
    layers = image.get("RootFS", {}).get("Layers", [])
    rec["platform"] = f"{image.get('Os')}/{image.get('Architecture')}"
    rec["repo_digests"] = sorted(image.get("RepoDigests") or [])
    # The registry digest of this ref's repository, when the image came from a registry (a local build has none).
    # An image can carry several digests of one repository (pulled by tag and by a platform manifest digest): a pinned
    # ref records the one it names.
    repo = repository(ref)
    pinned = f"{repo}@{ref.split('@', 1)[1]}" if rec["pinned"] else None
    rec["digest_ref"] = pinned if pinned in rec["repo_digests"] else \
        next((d for d in rec["repo_digests"] if d.split("@", 1)[0] == repo), None)
    if pinned and rec["digest_ref"] != pinned:
        p.append(f"the local image does not carry the digest {ref.split('@', 1)[1]}")
    try:
        code = int(open(path(".grype.exit")).read().strip())
    except (OSError, ValueError):
        code = None
    if code != 0:
        p.append(f"the scanner failed (exit {code}; see {name}.grype.log)")
    try:
        report = load_json(path(".grype.json"))
        matches = report["matches"]
        target = report["source"]["target"]
        desc = report["descriptor"]
        assert isinstance(matches, list) and desc["name"] == "grype"
    except (OSError, ValueError, KeyError, TypeError, AssertionError):
        p.append("no readable Grype JSON report")
        return rec
    rec["image_id"] = target.get("imageID")
    rec["grype"] = desc.get("version")
    status = (desc.get("db") or {}).get("status") or {}
    rec["db_built"], rec["db_from"] = status.get("built"), status.get("from")
    if not status.get("valid") or not rec["db_built"]:
        p.append("the report names no valid vulnerability database")
    # The report is of this image: the same layers (in both of Docker's image stores the layer list identifies the
    # content), the same platform, and for a pinned ref the same registry digest.
    if [l.get("digest") for l in target.get("layers") or []] != layers or not layers:
        p.append("the report is of another image (layers differ)")
    platform = f"{target.get('os')}/{target.get('architecture')}"
    if platform != PLATFORM or rec["platform"] != PLATFORM:
        p.append(f"platform {platform} (image {rec['platform']}), not {PLATFORM}")
    if rec["pinned"] and not any(d.endswith("@" + ref.split("@", 1)[1]) for d in target.get("repoDigests") or []):
        p.append("the report does not carry the pinned digest")
    rec["counts"] = counts(matches)
    rec["vulnerability_ids"] = len({m["vulnerability"]["id"] for m in matches})
    rec["matches"] = len(matches)
    return rec


def verify(out):
    targets, expected = read_targets(out)
    problems, records = [], []
    names = [t[0] for t in targets]
    for name in sorted({n for n in names if names.count(n) > 1}):
        problems.append(f"{name} is a target more than once")
    for name, kind, ref in expected:
        if name not in names:
            problems.append(f"{name} ({ref}) is used by docker/install/compose.yaml but was not scanned")
    for name, kind, ref in targets:
        if expected and name not in [e[0] for e in expected]:
            problems.append(f"{name} is scanned but docker/install/compose.yaml does not use it")
        records.append(check_target(out, name, kind, ref))
    by_id = {}
    for r in records:
        if r.get("image_id"):
            by_id.setdefault(r["image_id"], []).append(r["name"])
    for image_id, same in by_id.items():
        if len(same) > 1:
            problems.append(f"{' and '.join(same)} are the same image ({image_id[:19]})")
    try:
        db = load_json(os.path.join(out, "grype-db.json"))
    except (OSError, ValueError):
        db = {}
        problems.append("no record of the vulnerability database (grype-db.json)")
    built = {r.get("db_built") for r in records if r.get("db_built")}
    if db and (built - {db.get("built")}):
        problems.append(f"the targets were scanned with other databases ({', '.join(sorted(built))}) "
                        f"than the one fetched ({db.get('built')})")
    for r in records:
        problems += [f"{r['name']}: {x}" for x in r["problems"]]
    if not targets:
        problems.append("no targets")
    manifest = {"status": "ok" if not problems else "failed", "problems": problems,
                "created": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "commit": os.environ.get("COMMIT", ""), "tag": os.environ.get("TAG", "") or "none",
                "database": {k: db.get(k) for k in ("schemaVersion", "built", "from")},
                "scanner": records[0].get("grype") if records else None, "targets": records}
    with open(os.path.join(out, "scan-manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1)
    return manifest


def summary_lines(manifest, out):
    db = manifest["database"]
    lines = [f"== container scan (Grype {manifest.get('scanner')}, database built {db.get('built')}; "
             f"commit {manifest['commit'] or 'unknown'}, tag {manifest['tag']})"]
    for r in manifest["targets"]:
        ident = r.get("image_id") or "?"
        where = ", ".join(r.get("repo_digests") or []) or "local build, no registry digest"
        lines.append(f"-- {r['name']} ({r['ref']}{'' if r['pinned'] or r['kind'] == 'built' else ', by tag'})")
        lines.append(f"   image {ident}, {r.get('platform', '?')}; {where}")
        if "counts" in r:
            c = r["counts"]
            lines.append("   " + (", ".join("%s %d (%d with a fix)" % (s, *c[s]) for s in SEVERITIES if s in c)
                                  or "no known vulnerabilities")
                         + f"; {r['vulnerability_ids']} vulnerability ids, {r['matches']} package matches")
            table = os.path.join(out, r["name"] + ".grype.txt")
            if os.path.exists(table):
                hits = [l.rstrip() for l in open(table, encoding="utf-8") if re.search(r" (Critical|High) ", l)]
                lines += hits[:40] + ([f"   ... {len(hits) - 40} more in {r['name']}.grype.txt"] if len(hits) > 40 else [])
    if manifest["status"] == "ok":
        lines.append(f"== scan OK: {len(manifest['targets'])} images. Findings are judged by the policy, not here.")
    else:
        lines.append("== SCAN FAILED: the results are incomplete and must not be read as a clean scan")
        lines += ["   - " + p for p in manifest["problems"]]
    return lines


def cmd_verify(a):
    manifest = verify(a.outdir)
    text = "\n".join(summary_lines(manifest, a.outdir)) + "\n"
    write(os.path.join(a.outdir, "scan-summary.txt"), text)
    sys.stdout.write(text)
    return 0 if manifest["status"] == "ok" else 1


# ------------------------------------------------------------------------------------------------------------ policy
EXCEPTION_FIELDS = {"id": str, "images": list, "reason": str, "approved_by": str, "approved_on": datetime.date,
                    "expires": datetime.date}


def load_policy(path):
    """The policy file, checked. A broken file is an error, never an empty policy."""
    with open(path, "rb") as f:
        pol = tomllib.load(f)
    errors = []
    if not isinstance(pol.get("enforce"), bool):
        errors.append("`enforce` must be true or false")
    for key in ("block", "block_when_fixed", "review"):
        val = pol.get(key)
        if not isinstance(val, list) or any(s not in SEVERITIES for s in val):
            errors.append(f"`{key}` must be a list of {', '.join(SEVERITIES)}")
    exceptions = pol.get("exception", [])
    if not isinstance(exceptions, list) or not all(isinstance(ex, dict) for ex in exceptions):
        errors.append("`exception` must be a list of tables, each written as [[exception]]")
        exceptions = []
    for i, ex in enumerate(exceptions):
        for field, typ in EXCEPTION_FIELDS.items():
            if field in ("approved_by", "approved_on") and field not in ex:
                continue  # an exception without approval is allowed in the file; it is reported and not applied
            # A TOML date-time is also a datetime.date; only a plain date (YYYY-MM-DD) is accepted.
            if not (type(ex.get(field)) is typ) or ex.get(field) in ("", []):
                errors.append(f"exception {i + 1} ({ex.get('id', '?')}): `{field}` is missing or not a {typ.__name__}")
        if type(ex.get("approved_on")) is datetime.date and type(ex.get("expires")) is datetime.date \
                and ex["approved_on"] > ex["expires"]:
            errors.append(f"exception {i + 1} ({ex.get('id', '?')}): `approved_on` is after `expires`")
        if isinstance(ex.get("images"), list) and not all(isinstance(n, str) and n for n in ex["images"]):
            errors.append(f"exception {i + 1} ({ex.get('id', '?')}): `images` must be a list of image names (strings)")
        if "package" in ex and not isinstance(ex["package"], str):
            errors.append(f"exception {i + 1}: `package` must be a string")
        unknown = set(ex) - set(EXCEPTION_FIELDS) - {"package"}
        if unknown:
            errors.append(f"exception {i + 1}: unknown field(s) {', '.join(sorted(unknown))}")
    if errors:
        raise ValueError("; ".join(errors))
    return pol


def exception_state(ex, today):
    if not ex.get("approved_by") or type(ex.get("approved_on")) is not datetime.date or ex["approved_on"] > today:
        return "unapproved"
    if ex["expires"] < today:
        return "expired"
    return "valid"


def findings(out, manifest):
    """Unique findings of every target: (image, id, package, version, type) -> details."""
    result = {}
    for t in manifest["targets"]:
        report = load_json(os.path.join(out, t["name"] + ".grype.json"))
        for m in report["matches"]:
            v, a = m["vulnerability"], m["artifact"]
            key = (t["name"], v["id"], a["name"], a["version"], a.get("type", ""))
            fix = v.get("fix") or {}
            result.setdefault(key, {"image": t["name"], "id": v["id"], "package": a["name"], "version": a["version"],
                                    "type": a.get("type", ""), "severity": v.get("severity") or "Unknown",
                                    "fix_state": fix.get("state") or "unknown",
                                    "fixed_in": ", ".join(fix.get("versions") or [])})
    return result


def judge(found, pol, today):
    """Classifies every finding: block, review or report, then applies valid exceptions."""
    exceptions = []
    for ex in pol.get("exception", []):
        exceptions.append({**{k: (v.isoformat() if isinstance(v, datetime.date) else v) for k, v in ex.items()},
                           "state": exception_state(ex, today), "matched": 0})
    rows = []
    for key in sorted(found):
        f = dict(found[key])
        sev, fixed = f["severity"], f["fix_state"] == "fixed"
        if sev in pol["block"] or (sev in pol["block_when_fixed"] and fixed):
            f["class"] = "block"
        elif sev in pol["review"]:
            f["class"] = "review"
        else:
            f["class"] = "report"
        for ex in exceptions:
            if ex["id"] == f["id"] and f["image"] in ex["images"] and ex.get("package", f["package"]) == f["package"]:
                ex["matched"] += 1
                if ex["state"] == "valid" and f["class"] != "report":
                    f["exception"] = {"reason": ex["reason"], "approved_by": ex["approved_by"], "expires": ex["expires"]}
                    f["class"] = "excepted"
                elif ex["state"] != "valid":
                    f.setdefault("not_applied", []).append(ex["state"])
        rows.append(f)
    return rows, exceptions


def cmd_policy(a):
    try:
        manifest = load_json(os.path.join(a.outdir, "scan-manifest.json"))
    except (OSError, ValueError):
        print("error: no scan-manifest.json: run the scan (and its check) first", file=sys.stderr)
        return 2
    if manifest.get("status") != "ok":
        print("error: the scan failed; findings of an incomplete scan are not judged", file=sys.stderr)
        return 2
    try:
        pol = load_policy(a.policy)
    except (OSError, ValueError, tomllib.TOMLDecodeError) as e:
        print(f"error: policy {a.policy}: {e}", file=sys.stderr)
        return 2
    today = datetime.date.fromisoformat(a.today) if a.today else datetime.datetime.now(datetime.timezone.utc).date()
    rows, exceptions = judge(findings(a.outdir, manifest), pol, today)
    by = lambda c: [r for r in rows if r["class"] == c]
    blocked = bool(by("block"))
    verdict = ("blocked" if blocked else "pass") if pol["enforce"] else ("would block" if blocked else "pass")
    result = {"policy": os.path.relpath(a.policy, ROOT) if a.policy.startswith(ROOT) else a.policy,
              "enforced": pol["enforce"], "verdict": verdict, "evaluated_on": today.isoformat(),
              "rules": {k: pol[k] for k in ("block", "block_when_fixed", "review")},
              "scan": {"database_built": manifest["database"].get("built"), "commit": manifest["commit"],
                       "tag": manifest["tag"], "targets": {t["name"]: t.get("image_id") for t in manifest["targets"]}},
              "counts": {c: len(by(c)) for c in ("block", "review", "excepted", "report")},
              "exceptions": exceptions, "findings": rows}
    mode = "enforced" if pol["enforce"] else "report only: enforce = false, nothing fails on findings"
    lines = [f"== policy ({mode}): {verdict.upper()}",
             "   block %(block)d, review %(review)d, excepted %(excepted)d, report only %(report)d" % result["counts"]
             + " (unique findings per image; rules: block %s; block when fixed %s; review %s)"
             % (pol["block"] or "-", pol["block_when_fixed"] or "-", pol["review"] or "-")]
    for c, title in (("block", "blocking"), ("review", "to review (no fixed version is not an acceptance)")):
        if by(c):
            lines.append(f"-- {title}:")
            lines += ["   %-10s %-24s %-28s %-24s %-9s %s" % (r["image"], r["id"], r["package"], r["version"],
                                                              r["severity"], r["fixed_in"] or r["fix_state"])
                      for r in by(c)[:60]]
            if len(by(c)) > 60:
                lines.append(f"   ... {len(by(c)) - 60} more in policy.json")
    for ex in exceptions:
        note = {"valid": "applied" if ex["matched"] else "matches nothing now: remove it or check its scope",
                "expired": f"EXPIRED on {ex['expires']}: not applied", "unapproved": "NOT APPROVED: not applied"}
        lines.append(f"   exception {ex['id']} ({', '.join(ex['images'])}{', ' + ex['package'] if ex.get('package') else ''}): "
                     f"{note[ex['state']]} ({ex['matched']} findings)")
    text = "\n".join(lines) + "\n"
    with open(os.path.join(a.outdir, "policy.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, indent=1)
    write(os.path.join(a.outdir, "policy.txt"), text)
    sys.stdout.write(text)
    return 1 if verdict == "blocked" else 0


# -------------------------------------------------------------------------------------------------------------- diff
def report_files(d):
    """{image name: Grype JSON path} of a scan directory (NAME.grype.json) or of release assets (sbom-NAME.grype.json)."""
    files = {}
    for f in sorted(os.listdir(d)):
        m = re.fullmatch(r"(?:sbom-)?(.+)\.grype\.json", f)
        if m:
            files[m.group(1)] = os.path.join(d, f)
    return files


def side(d):
    files = report_files(d)
    found, meta = {}, {}
    for name, path in files.items():
        report = load_json(path)
        meta[name] = {"image_id": report["source"]["target"].get("imageID"),
                      "database_built": ((report["descriptor"].get("db") or {}).get("status") or {}).get("built")}
        for m in report["matches"]:
            v, a = m["vulnerability"], m["artifact"]
            fix = v.get("fix") or {}
            # Keyed without the version: a package that moved to a release that is still affected is a change of that
            # finding, not a new one. Copies of one package (two versions, or one per binary) are kept together, so a
            # copy that is fixed, or a new affected copy, shows as a change instead of one copy hiding the other.
            key = (name, v["id"], a["name"])
            entry = found.setdefault(key, {"versions": set(), "severity": v.get("severity") or "Unknown",
                                           "fix": set(), "fixed_in": set()})
            entry["versions"].add(a["version"])
            entry["fix"].add(fix.get("state") or "unknown")
            entry["fixed_in"].update(fix.get("versions") or [])
    for entry in found.values():
        entry["version"] = ", ".join(sorted(entry.pop("versions")))
        entry["fix"] = ", ".join(sorted(entry["fix"]))
        entry["fixed_in"] = ", ".join(sorted(entry["fixed_in"]))
    return found, meta


def cmd_diff(a):
    old, old_meta = side(a.old)
    new, new_meta = side(a.new)
    if not old_meta or not new_meta:
        print("error: no Grype reports in " + (a.old if not old_meta else a.new), file=sys.stderr)
        return 2
    both = set(old_meta) & set(new_meta)
    added = sorted(k for k in new if k[0] in both and k not in old)
    gone = sorted(k for k in old if k[0] in both and k not in new)
    changed = sorted(k for k in new if k in old and new[k] != old[k])
    result = {"old": {"dir": a.old, "images": old_meta}, "new": {"dir": a.new, "images": new_meta},
              "only_old": sorted(set(old_meta) - both), "only_new": sorted(set(new_meta) - both),
              "new_findings": [dict(zip(("image", "id", "package"), k), **new[k]) for k in added],
              "resolved": [dict(zip(("image", "id", "package"), k), **old[k]) for k in gone],
              "changed": [dict(zip(("image", "id", "package"), k), old=old[k], new=new[k]) for k in changed]}
    lines = [f"== changes from {a.old} to {a.new}"]
    for name in sorted(set(old_meta) ^ set(new_meta)):
        lines.append(f"-- {name}: only in {'NEW' if name in new_meta else 'OLD'}, not compared")
    for name in sorted(both):
        o, n = old_meta[name], new_meta[name]
        same = "same image" if o.get("image_id") == n.get("image_id") else "OTHER IMAGE"
        lines.append(f"-- {name}: {same} ({(o.get('image_id') or 'none')[:19]} -> {(n.get('image_id') or 'none')[:19]}), "
                     f"database {o.get('database_built')} -> {n.get('database_built')}")
    lines.append("   (with the same image, a change comes from the database; with the same database, from the image)")
    for title, keys, src in (("new", added, new), ("resolved", gone, old)):
        lines.append(f"-- {title}: {len(keys)}")
        lines += ["   %-10s %-24s %-28s %-24s %-9s %s" % (*k, src[k]["version"], src[k]["severity"],
                                                          src[k]["fixed_in"] or src[k]["fix"])
                  for k in keys[:100]] + ([f"   ... {len(keys) - 100} more in diff.json"] if len(keys) > 100 else [])
    lines.append(f"-- changed: {len(changed)}")
    lines += ["   %-10s %-24s %-28s %s -> %s" % (*k, "%s %s/%s" % (old[k]["version"], old[k]["severity"], old[k]["fix"]),
                                                 "%s %s/%s" % (new[k]["version"], new[k]["severity"], new[k]["fix"]))
              for k in changed[:100]]
    lines += [f"   ... {len(changed) - 100} more in diff.json"] if len(changed) > 100 else []
    text = "\n".join(lines) + "\n"
    if a.out:
        os.makedirs(a.out, exist_ok=True)
        with open(os.path.join(a.out, "diff.json"), "w", encoding="utf-8") as f:
            json.dump(result, f, indent=1)
        write(os.path.join(a.out, "diff.txt"), text)
    sys.stdout.write(text)
    return 0


# --------------------------------------------------------------------------------------------------- release-targets
def cmd_release_targets(a):
    """IMAGE_<NAME>=REF lines for a rescan of a release: every image by the digest recorded at release time. A release
    made before scan manifests were attached has only its three image digests in the notes; its other images were not
    recorded and are scanned by tag (the manifest of the rescan says `pinned: false` for them)."""
    lines = {}
    manifest = os.path.join(a.dir, "sbom-scan-manifest.json")
    if os.path.exists(manifest):
        for t in load_json(manifest)["targets"]:
            if not t.get("digest_ref"):
                raise SystemExit(f"error: the release's manifest has no registry digest for {t['name']}")
            lines[t["name"]] = t["digest_ref"]
    elif a.notes:
        text = open(a.notes, encoding="utf-8").read()
        for repo, digest in re.findall(r"\|\s*`([a-z0-9./-]+)`\s*\|\s*`[^`]*`\s*\|\s*`(sha256:[0-9a-f]{64})`\s*\|", text):
            lines[image_name(repo)] = f"{repo}@{digest}"
    if not lines:
        raise SystemExit("error: neither a scan manifest nor image digests found for this release")
    for name, ref in sorted(lines.items()):
        if not REF.fullmatch(ref):
            raise SystemExit(f"error: unexpected image reference {ref!r}")
        print(f"{env_name(name)}={ref}")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("expected"); p.add_argument("--root", default=ROOT); p.add_argument("--install")
    p = sub.add_parser("verify"); p.add_argument("outdir")
    p = sub.add_parser("policy"); p.add_argument("outdir"); p.add_argument("policy"); p.add_argument("--today")
    p = sub.add_parser("diff"); p.add_argument("old"); p.add_argument("new"); p.add_argument("--out")
    p = sub.add_parser("release-targets"); p.add_argument("dir"); p.add_argument("--notes")
    a = ap.parse_args()
    return {"expected": cmd_expected, "verify": cmd_verify, "policy": cmd_policy, "diff": cmd_diff,
            "release-targets": cmd_release_targets}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
