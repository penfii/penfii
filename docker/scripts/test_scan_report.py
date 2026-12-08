#!/usr/bin/env python3
"""Tests of docker/scripts/scan-report.py on made-up scan directories (no Docker, no network):
  python3 -I docker/scripts/test_scan_report.py
"""
import hashlib, importlib.util, json, os, subprocess, sys, tempfile, unittest

sys.dont_write_bytecode = True  # no __pycache__ next to the scripts
HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "scan-report.py")
spec = importlib.util.spec_from_file_location("scan_report", TOOL)
scan_report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scan_report)

DB = {"schemaVersion": "v6.1.10", "built": "2026-12-07T06:29:24Z", "from": "https://example.invalid/db.tar.zst",
      "valid": True}
D1, D2 = "sha256:" + "1" * 64, "sha256:" + "2" * 64


def sha(text):
    return "sha256:" + hashlib.sha256(text.encode()).hexdigest()


def layers(name):
    return [sha(f"{name} layer {i}") for i in range(2)]


def match(vid, pkg, version, severity, fixed=None, state=None):
    return {"vulnerability": {"id": vid, "severity": severity,
                              "fix": {"state": state or ("fixed" if fixed else "not-fixed"),
                                      "versions": [fixed] if fixed else []}},
            "artifact": {"name": pkg, "version": version, "type": "deb"}}


class Scan:
    """A scan directory as supply-chain.sh leaves it."""

    def __init__(self, tmp):
        self.dir = tmp
        self.expected, self.targets = [], []
        with open(os.path.join(tmp, "grype-db.json"), "w") as f:
            json.dump(DB, f)

    def expect(self, name, kind, ref):
        self.expected.append((name, kind, ref))
        return self

    def image(self, name, kind, ref, matches=(), *, repo_digest=None, report_layers=None, platform="linux/amd64",
              code=0, report=True, db=None, image_id=None, repo_digests=None):
        self.targets.append((name, kind, ref))
        lay = layers(name)
        os_, arch = platform.split("/")
        digests = repo_digests or ([repo_digest] if repo_digest else [])
        with open(os.path.join(self.dir, name + ".image.json"), "w") as f:
            json.dump([{"Id": "sha256:" + "9" * 64, "RepoDigests": digests, "Os": "linux", "Architecture": "amd64",
                        "RootFS": {"Layers": lay}}], f)
        with open(os.path.join(self.dir, name + ".grype.exit"), "w") as f:
            f.write(f"{code}\n")
        if report:
            with open(os.path.join(self.dir, name + ".grype.json"), "w") as f:
                json.dump({"matches": list(matches),
                           "source": {"target": {"imageID": image_id or sha(f"{name} config"),
                                                 "layers": [{"digest": d} for d in (report_layers or lay)],
                                                 "repoDigests": digests, "os": os_, "architecture": arch}},
                           "descriptor": {"name": "grype", "version": "0.122.1", "db": {"status": db or DB}}}, f)
        return self

    def write(self):
        with open(os.path.join(self.dir, "targets.txt"), "w") as f:
            for t in self.expected:
                f.write("expected %s %s %s\n" % t)
            for t in self.targets:
                f.write("%s %s %s\n" % t)


def run(*args):
    p = subprocess.run([sys.executable, "-I", TOOL, *args], capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


class Verify(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.scan = Scan(self.tmp.name)
        self.scan.expect("web", "built", "ghcr.io/penfii/web:dev")
        self.scan.expect("postgres", "external", "postgres:17")

    def tearDown(self):
        self.tmp.cleanup()

    def verify(self):
        self.scan.write()
        code, out = run("verify", self.tmp.name)
        with open(os.path.join(self.tmp.name, "scan-manifest.json")) as f:
            return code, out, json.load(f)

    def test_complete_scan_passes(self):
        self.scan.image("web", "built", "penfii-web:local", [match("CVE-1", "busybox", "1", "High", "2")])
        self.scan.image("postgres", "external", f"postgres@{D1}", repo_digest=f"postgres@{D1}")
        code, out, m = self.verify()
        self.assertEqual(code, 0, out)
        self.assertEqual(m["status"], "ok")
        self.assertIn("scan OK: 2 images", out)
        pg = next(t for t in m["targets"] if t["name"] == "postgres")
        self.assertEqual(pg["digest_ref"], f"postgres@{D1}")
        self.assertEqual(m["database"]["built"], DB["built"])
        web = next(t for t in m["targets"] if t["name"] == "web")
        self.assertEqual(web["counts"], {"High": [1, 1]})

    def test_built_image_pinned_by_digest(self):
        # A rescan scans the release's own images by the digest it recorded.
        self.scan.image("web", "built", f"ghcr.io/penfii/web@{D1}", repo_digest=f"ghcr.io/penfii/web@{D1}")
        self.scan.image("postgres", "external", "postgres:17")
        code, out, m = self.verify()
        self.assertEqual(code, 0, out)
        web = next(t for t in m["targets"] if t["name"] == "web")
        self.assertEqual((web["kind"], web["pinned"], web["digest_ref"]), ("built", True, f"ghcr.io/penfii/web@{D1}"))

    def test_pinned_digest_is_chosen_among_several(self):
        self.scan.image("web", "built", "penfii-web:local")
        self.scan.image("postgres", "external", f"postgres@{D2}", repo_digests=[f"postgres@{D1}", f"postgres@{D2}"])
        code, out, m = self.verify()
        self.assertEqual(code, 0, out)
        self.assertEqual(next(t for t in m["targets"] if t["name"] == "postgres")["digest_ref"], f"postgres@{D2}")

    def test_missing_target_fails(self):
        self.scan.image("web", "built", "penfii-web:local")
        code, out, m = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("postgres (postgres:17) is used by docker/install/compose.yaml but was not scanned", out)
        self.assertIn("SCAN FAILED", out)

    def test_target_not_in_compose_and_twice(self):
        self.scan.image("web", "built", "penfii-web:local").image("postgres", "external", "postgres:17")
        self.scan.image("web", "built", "penfii-web:other").image("redis", "external", "redis:7")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("web is a target more than once", out)
        self.assertIn("redis is scanned but docker/install/compose.yaml does not use it", out)

    def test_same_image_under_two_names(self):
        self.scan.image("web", "built", "penfii-web:local", image_id=D2)
        self.scan.image("postgres", "external", "postgres:17", image_id=D2)
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("web and postgres are the same image", out)

    def test_scanner_error_fails(self):
        self.scan.image("web", "built", "penfii-web:local", code=1, report=False)
        self.scan.image("postgres", "external", "postgres:17")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("web: the scanner failed (exit 1", out)
        self.assertIn("web: no readable Grype JSON report", out)

    def test_broken_report_fails(self):
        self.scan.image("web", "built", "penfii-web:local").image("postgres", "external", "postgres:17")
        with open(os.path.join(self.tmp.name, "web.grype.json"), "w") as f:
            f.write('{"matches": [')
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("web: no readable Grype JSON report", out)

    def test_report_of_another_image_fails(self):
        self.scan.image("web", "built", "penfii-web:local", report_layers=layers("other"))
        self.scan.image("postgres", "external", "postgres:17")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("web: the report is of another image (layers differ)", out)

    def test_wrong_digest_fails(self):
        self.scan.image("web", "built", "penfii-web:local")
        self.scan.image("postgres", "external", f"postgres@{D1}", repo_digest=f"postgres@{D2}")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn(f"postgres: the local image does not carry the digest {D1}", out)
        self.assertIn("postgres: the report does not carry the pinned digest", out)

    def test_other_platform_fails(self):
        self.scan.image("web", "built", "penfii-web:local", platform="linux/arm64")
        self.scan.image("postgres", "external", "postgres:17")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("web: platform linux/arm64", out)

    def test_different_databases_fail(self):
        self.scan.image("web", "built", "penfii-web:local", db={**DB, "built": "2026-12-01T00:00:00Z"})
        self.scan.image("postgres", "external", "postgres:17")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("scanned with other databases", out)

    def test_no_database_fails(self):
        os.remove(os.path.join(self.tmp.name, "grype-db.json"))
        self.scan.image("web", "built", "penfii-web:local", db={"valid": False})
        self.scan.image("postgres", "external", "postgres:17")
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("no record of the vulnerability database", out)
        self.assertIn("web: the report names no valid vulnerability database", out)

    def test_image_not_available_fails(self):
        self.scan.image("web", "built", "penfii-web:local").image("postgres", "external", "postgres:17")
        os.remove(os.path.join(self.tmp.name, "postgres.image.json"))
        code, out, _ = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("postgres: image not available", out)


POLICY = """enforce = %s
block = ["Critical"]
block_when_fixed = ["High"]
review = ["High"]
%s
"""


class Policy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        scan = Scan(self.tmp.name)
        scan.expect("web", "built", "w").expect("postgres", "external", "p")
        scan.image("web", "built", "penfii-web:local", [
            match("CVE-CRIT", "zlib", "1", "Critical", state="wont-fix"),
            match("CVE-HIGH-FIX", "busybox", "1", "High", "2"),
            match("CVE-HIGH-FIX", "busybox", "1", "High", "2"),  # the same finding twice counts once
            match("CVE-HIGH-NOFIX", "go-jose", "3", "High"),
            match("CVE-MED", "ssl", "1", "Medium", "2")])
        scan.image("postgres", "external", "postgres:17", [match("CVE-HIGH-FIX", "busybox", "1", "High", "2")])
        scan.write()
        self.assertEqual(run("verify", self.tmp.name)[0], 0)

    def tearDown(self):
        self.tmp.cleanup()

    def judge(self, enforce="false", exceptions="", today="2026-12-07"):
        path = os.path.join(self.tmp.name, "policy.toml")
        with open(path, "w") as f:
            f.write(POLICY % (enforce, exceptions))
        code, out = run("policy", self.tmp.name, path, "--today", today)
        result = None
        if os.path.exists(os.path.join(self.tmp.name, "policy.json")):
            with open(os.path.join(self.tmp.name, "policy.json")) as f:
                result = json.load(f)
        return code, out, result

    def classes(self, result):
        return {(r["image"], r["id"]): r["class"] for r in result["findings"]}

    def test_classes(self):
        code, out, r = self.judge()
        self.assertEqual(code, 0, out)
        self.assertEqual(self.classes(r), {("web", "CVE-CRIT"): "block", ("web", "CVE-HIGH-FIX"): "block",
                                           ("web", "CVE-HIGH-NOFIX"): "review", ("web", "CVE-MED"): "report",
                                           ("postgres", "CVE-HIGH-FIX"): "block"})
        self.assertEqual(r["counts"], {"block": 3, "review": 1, "excepted": 0, "report": 1})
        self.assertEqual(r["verdict"], "would block")
        self.assertIn("WOULD BLOCK", out)

    def test_enforced_blocks(self):
        code, out, r = self.judge("true")
        self.assertEqual(code, 1)
        self.assertEqual(r["verdict"], "blocked")

    def test_raw_reports_are_not_changed(self):
        before = open(os.path.join(self.tmp.name, "web.grype.json")).read()
        self.judge("true")
        self.assertEqual(open(os.path.join(self.tmp.name, "web.grype.json")).read(), before)
        self.assertTrue(os.path.exists(os.path.join(self.tmp.name, "policy.txt")))

    def exception(self, vid, images='["web"]', extra=""):
        return f'[[exception]]\nid = "{vid}"\nimages = {images}\nreason = "not reachable"\n{extra}\n'

    APPROVED = 'approved_by = "maintainer"\napproved_on = 2026-12-01\n'

    def test_valid_exceptions_pass_enforced(self):
        ex = (self.exception("CVE-CRIT", extra=self.APPROVED + "expires = 2027-01-01")
              + self.exception("CVE-HIGH-FIX", '["web", "postgres"]', 'package = "busybox"\n' + self.APPROVED
                               + "expires = 2027-01-01"))
        code, out, r = self.judge("true", ex)
        self.assertEqual(code, 0, out)
        self.assertEqual(r["verdict"], "pass")
        self.assertEqual(r["counts"]["excepted"], 3)
        self.assertEqual(r["counts"]["review"], 1)
        self.assertIn("applied (1 findings)", out)

    def test_exception_scope_is_the_named_images(self):
        ex = self.exception("CVE-HIGH-FIX", extra=self.APPROVED + "expires = 2027-01-01")
        _, _, r = self.judge("false", ex)
        self.assertEqual(self.classes(r)[("web", "CVE-HIGH-FIX")], "excepted")
        self.assertEqual(self.classes(r)[("postgres", "CVE-HIGH-FIX")], "block")

    def test_exception_scope_is_the_named_package(self):
        ex = self.exception("CVE-HIGH-FIX", extra='package = "openssl"\n' + self.APPROVED + "expires = 2027-01-01")
        _, out, r = self.judge("false", ex)
        self.assertEqual(self.classes(r)[("web", "CVE-HIGH-FIX")], "block")
        self.assertIn("matches nothing now", out)

    def test_exception_of_a_review_finding(self):
        ex = self.exception("CVE-HIGH-NOFIX", extra=self.APPROVED + "expires = 2027-01-01")
        code, out, r = self.judge("false", ex)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.classes(r)[("web", "CVE-HIGH-NOFIX")], "excepted")
        self.assertEqual(r["counts"]["review"], 0)
        self.assertEqual(r["counts"]["excepted"], 1)

    def test_expired_exception_is_not_applied(self):
        ex = self.exception("CVE-CRIT", extra=self.APPROVED + "expires = 2026-12-06")
        code, out, r = self.judge("true", ex)
        self.assertEqual(code, 1)
        self.assertEqual(self.classes(r)[("web", "CVE-CRIT")], "block")
        self.assertIn("EXPIRED on 2026-12-06: not applied", out)

    def test_exception_valid_on_its_last_day(self):
        ex = self.exception("CVE-CRIT", extra=self.APPROVED + "expires = 2026-12-07")
        _, _, r = self.judge("false", ex)
        self.assertEqual(self.classes(r)[("web", "CVE-CRIT")], "excepted")

    def test_unapproved_exception_is_not_applied(self):
        ex = self.exception("CVE-CRIT", extra="expires = 2027-01-01")
        code, out, r = self.judge("true", ex)
        self.assertEqual(code, 1)
        self.assertEqual(self.classes(r)[("web", "CVE-CRIT")], "block")
        self.assertIn("NOT APPROVED: not applied", out)

    def test_exception_approved_in_the_future_is_not_applied(self):
        ex = self.exception("CVE-CRIT", extra='approved_by = "maintainer"\napproved_on = 2026-12-08\nexpires = 2027-01-01')
        code, out, r = self.judge("true", ex)
        self.assertEqual(code, 1)
        self.assertEqual(self.classes(r)[("web", "CVE-CRIT")], "block")
        self.assertIn("NOT APPROVED: not applied", out)

    def test_exception_that_matches_nothing_is_reported(self):
        ex = self.exception("CVE-GONE", extra=self.APPROVED + "expires = 2027-01-01")
        _, out, _ = self.judge("false", ex)
        self.assertIn("matches nothing now", out)

    def test_invalid_policy_is_an_error(self):
        for bad in (self.exception("CVE-CRIT", extra=self.APPROVED),  # no expiry
                    '[[exception]]\nid = "CVE-CRIT"\nimages = ["web"]\nreason = ""\nexpires = 2027-01-01\n',
                    self.exception("CVE-CRIT", extra=self.APPROVED + "expires = 2027-01-01\nscope = 1"),
                    # a date-time is not a date
                    self.exception("CVE-CRIT", extra=self.APPROVED + "expires = 2027-01-01T00:00:00Z"),
                    # approved after it expired
                    self.exception("CVE-CRIT", extra='approved_by = "m"\napproved_on = 2027-02-01\nexpires = 2027-01-01')):
            code, out, _ = self.judge("false", bad)
            self.assertEqual(code, 2, bad)
            self.assertIn("error: policy", out)
        path = os.path.join(self.tmp.name, "policy.toml")
        with open(path, "w") as f:
            f.write('enforce = "yes"\nblock = ["Severe"]\nblock_when_fixed = []\nreview = []\n')
        code, out = run("policy", self.tmp.name, path)
        self.assertEqual(code, 2)
        self.assertIn("`enforce` must be true or false", out)

    def test_malformed_policy_is_an_error_not_a_crash(self):
        dated = self.APPROVED + "expires = 2027-01-01"
        for bad, message in (
                # [exception] instead of [[exception]]: a table, not a list of tables
                ('[exception]\nid = "CVE-CRIT"\nimages = ["web"]\nreason = "r"\n' + dated, "`exception` must be a list"),
                ('exception = ["CVE-CRIT"]\n', "`exception` must be a list"),
                (self.exception("CVE-CRIT", '["web", 1]', dated), "`images` must be a list of image names"),
                (self.exception("CVE-CRIT", '"web"', dated), "`images` is missing or not a list"),
                ('[[exception]]\nid = 5\nimages = ["web"]\nreason = "r"\n' + dated, "`id` is missing or not a str"),
                (self.exception("CVE-CRIT", extra='package = 1\n' + dated), "`package` must be a string"),
                (self.exception("CVE-CRIT", extra='approved_by = 3\napproved_on = 2026-12-01\nexpires = 2027-01-01'),
                 "`approved_by` is missing or not a str")):
            code, out, result = self.judge("true", bad)
            self.assertEqual(code, 2, (bad, out))
            self.assertIn(message, out)
            self.assertNotIn("Traceback", out)
            self.assertIsNone(result, "policy.json is written only for a valid policy")

    def test_failed_scan_is_not_judged(self):
        os.remove(os.path.join(self.tmp.name, "web.grype.json"))
        self.assertEqual(run("verify", self.tmp.name)[0], 1)
        code, out, _ = self.judge("false")
        self.assertEqual(code, 2)
        self.assertIn("the scan failed", out)

    def test_repository_policy_file_is_valid(self):
        pol = scan_report.load_policy(os.path.join(os.path.dirname(os.path.dirname(HERE)), "docker/scan-policy.toml"))
        self.assertIsInstance(pol["enforce"], bool)


class Diff(unittest.TestCase):
    def test_new_resolved_changed(self):
        with tempfile.TemporaryDirectory() as old, tempfile.TemporaryDirectory() as new:
            # E moved to another version that is still affected: a change, not a new finding.
            Scan(old).image("web", "built", "w", [match("A", "p", "1", "High"), match("B", "p", "1", "High"),
                                                  match("C", "p", "1", "Medium"), match("E", "q", "1", "Medium")]
                            ).image("gone", "built", "g")
            os.rename(os.path.join(old, "web.grype.json"), os.path.join(old, "sbom-web.grype.json"))
            Scan(new).image("web", "built", "w", [match("A", "p", "1", "High"), match("C", "p", "1", "High", "2"),
                                                  match("D", "p", "1", "Low"), match("E", "q", "2", "Medium")])
            code, out = run("diff", old, new, "--out", new)
            self.assertEqual(code, 0, out)
            d = json.load(open(os.path.join(new, "diff.json")))
            self.assertEqual([f["id"] for f in d["new_findings"]], ["D"])
            self.assertEqual([f["id"] for f in d["resolved"]], ["B"])
            self.assertEqual([(f["id"], f["old"]["severity"], f["new"]["severity"]) for f in d["changed"]],
                             [("C", "Medium", "High"), ("E", "Medium", "Medium")])
            self.assertEqual([(f["old"]["version"], f["new"]["version"]) for f in d["changed"]], [("1", "1"), ("1", "2")])
            self.assertEqual(d["only_old"], ["gone"])
            self.assertIn("gone: only in OLD, not compared", out)

    def test_copies_of_one_package_are_compared_together(self):
        with tempfile.TemporaryDirectory() as old, tempfile.TemporaryDirectory() as new:
            # Two copies of stdlib are affected; one is fixed later. The other must not hide the change, in any order.
            Scan(old).image("silo", "external", "s", [match("G", "stdlib", "1.1", "High", "1.3"),
                                                       match("G", "stdlib", "1.2", "High", "1.3")])
            Scan(new).image("silo", "external", "s", [match("G", "stdlib", "1.2", "High", "1.3")])
            code, out = run("diff", old, new, "--out", new)
            self.assertEqual(code, 0, out)
            d = json.load(open(os.path.join(new, "diff.json")))
            self.assertEqual([(f["old"]["version"], f["new"]["version"]) for f in d["changed"]], [("1.1, 1.2", "1.2")])
            self.assertEqual(d["new_findings"], [])
            self.assertEqual(d["resolved"], [])


class Targets(unittest.TestCase):
    def test_expected_images(self):
        install = {"services": {"core-api": {"image": "ghcr.io/penfii/core-api:dev"},
                                "admin-cli": {"image": "ghcr.io/penfii/core-api:dev"},
                                "postgres": {"image": "postgres:17"}, "minio": {"image": "pgsty/silo:R1"},
                                "minio-setup": {"image": "pgsty/silo:R1"}}}
        source = {"services": {"core-api": {"build": {}}, "admin-cli": {}, "postgres": {}, "minio": {},
                               "minio-setup": {}}}
        self.assertEqual(scan_report.expected_images(install, source),
                         [("core-api", "built", "ghcr.io/penfii/core-api:dev"), ("postgres", "external", "postgres:17"),
                          ("silo", "external", "pgsty/silo:R1")])
        install["services"]["minio-setup"]["image"] = "pgsty/silo:R2"
        with self.assertRaises(SystemExit):
            scan_report.expected_images(install, source)

    def test_repository(self):
        self.assertEqual(scan_report.repository("ghcr.io/penfii/web:1.0"), "ghcr.io/penfii/web")
        self.assertEqual(scan_report.repository("localhost:5000/web"), "localhost:5000/web")
        self.assertEqual(scan_report.repository(f"postgres@{D1}"), "postgres")

    def test_release_targets_from_manifest(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "sbom-scan-manifest.json"), "w") as f:
                json.dump({"targets": [{"name": "web", "digest_ref": f"ghcr.io/penfii/web@{D1}"},
                                       {"name": "silo", "digest_ref": f"pgsty/silo@{D2}"}]}, f)
            code, out = run("release-targets", d)
            self.assertEqual(code, 0, out)
            self.assertEqual(out.split(), [f"IMAGE_SILO=pgsty/silo@{D2}", f"IMAGE_WEB=ghcr.io/penfii/web@{D1}"])
            with open(os.path.join(d, "sbom-scan-manifest.json"), "w") as f:
                json.dump({"targets": [{"name": "web", "digest_ref": None}]}, f)
            self.assertNotEqual(run("release-targets", d)[0], 0)

    def test_release_targets_refuse_a_bad_ref(self):
        # The lines go to $GITHUB_ENV: a newline or a shell character in a ref must never get through.
        for ref in (f"ghcr.io/penfii/web@{D1}\n", f"ghcr.io/penfii/web@{D1}\nIMAGE_X=evil", "web;id", "Web:1"):
            with tempfile.TemporaryDirectory() as d:
                with open(os.path.join(d, "sbom-scan-manifest.json"), "w") as f:
                    json.dump({"targets": [{"name": "web", "digest_ref": ref}]}, f)
                code, out = run("release-targets", d)
                self.assertNotEqual(code, 0, ref)
                self.assertIn("unexpected image reference", out)
                self.assertNotIn("IMAGE_WEB=", out)

    def test_release_targets_from_notes(self):
        with tempfile.TemporaryDirectory() as d:
            notes = os.path.join(d, "notes.md")
            with open(notes, "w") as f:
                f.write("| Image | Tag | Digest |\n| --- | --- | --- |\n"
                        f"| `ghcr.io/penfii/core-api` | `0.5.3` | `{D1}` |\n| `ghcr.io/penfii/web` | `0.5.3` | `{D2}` |\n")
            code, out = run("release-targets", d, "--notes", notes)
            self.assertEqual(code, 0, out)
            self.assertEqual(out.split(), [f"IMAGE_CORE_API=ghcr.io/penfii/core-api@{D1}",
                                           f"IMAGE_WEB=ghcr.io/penfii/web@{D2}"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
