#!/usr/bin/env bash
# usage: scripts/ci/local.sh [REF]          (make ci [REF=...])
#        scripts/ci/local.sh --status [REF] (make ci-status [REF=...])
#
# Runs every job of .github/workflows/ci.yml on this machine, on a clean clone of one commit (default HEAD), with the
# same job scripts (scripts/ci/*.sh), and writes a record of what was checked:
#   <git dir>/penfii-ci/<commit>.json   commit, tree, per-job result and seconds, machine and tool versions
#   <git dir>/penfii-ci/<commit>/*.log  the output of each job
# `--status` passes only when REF has a record whose tree is REF's tree, every required job passed and (for HEAD) the
# working tree has no uncommitted change, so a result is never reused for other source.
#
# The clone holds the whole history (gitleaks scans all of it). Uncommitted changes are not checked: commit first.
# Like GitHub's 4-CPU runners, the two server shards and client-check each run on 4 CPUs of their own (taskset), with
# 4 test threads per shard and 2 vitest workers; the other jobs share the remaining CPUs. JOBS="a b" runs only those jobs
# (the record is then partial and never counts as a pass). CI_WORK (default ~/.cache/penfii-ci) holds the clone and
# the Cargo build caches (build-quick, build-shard-1, build-shard-2). A cache is only worth its dependencies (the fresh
# clone rebuilds every workspace crate), so incremental compilation is off, as on GitHub, and the caches start over when
# Cargo.lock or the toolchain changes: what a lock file no longer names would otherwise stay for ever.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GIT_DIR="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)"
RECORDS="$GIT_DIR/penfii-ci"
ALL_JOBS=(server-quick server-deny server-test-shard-1 server-test-shard-2 server-test client-check client-audit contract
  docker gitleaks supply-chain supply-chain-scan)
# Report-only, as in the workflow (its step has continue-on-error): the result is recorded but does not fail the run.
REPORT_ONLY=(supply-chain-scan)

status() {
  local ref="${1:-HEAD}" commit tree record
  commit="$(git -C "$ROOT" rev-parse --verify "$ref^{commit}")"
  tree="$(git -C "$ROOT" rev-parse "$commit^{tree}")"
  record="$RECORDS/$commit.json"
  [[ -f "$record" ]] || { echo "no local CI record for $commit: run make ci" >&2; return 1; }
  if python3 -I - "$record" "$commit" "$tree" <<'PY'
import json, sys
record, commit, tree = sys.argv[1:4]
r = json.load(open(record))
problems = []
if r.get("commit") != commit: problems.append("record is for commit %s" % r.get("commit"))
if r.get("tree") != tree: problems.append("record is for tree %s, the commit has %s" % (r.get("tree"), tree))
if r.get("partial"): problems.append("only some jobs ran: %s" % " ".join(r.get("jobs", {})))
if r.get("result") != "pass": problems.append("result %s" % r.get("result"))
for name, job in r.get("jobs", {}).items():
    print("  %-22s %-10s %5ss" % (name, job["result"], job["seconds"]))
print("commit %s tree %s, finished %s" % (commit, tree, r.get("finished")))
if problems:
    print("NOT VERIFIED: " + "; ".join(problems), file=sys.stderr); sys.exit(1)
print("local CI: PASS for this commit and tree")
PY
  then :; else return 1; fi
  if [[ "$ref" == HEAD ]] && [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
    echo "NOT VERIFIED: the working tree has uncommitted changes that the record does not cover" >&2
    return 1
  fi
}

if [[ "${1:-}" == --status ]]; then
  status "${2:-HEAD}"
  exit
fi

REF="${1:-HEAD}"
COMMIT="$(git -C "$ROOT" rev-parse --verify "$REF^{commit}")"
TREE="$(git -C "$ROOT" rev-parse "$COMMIT^{tree}")"
if [[ "$REF" == HEAD && -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  echo "warning: uncommitted changes are not checked; the run checks commit ${COMMIT:0:12} only" >&2
fi
read -r -a JOBS <<< "${JOBS:-${ALL_JOBS[*]}}"
PARTIAL=false
[[ "${JOBS[*]}" == "${ALL_JOBS[*]}" ]] || PARTIAL=true

CI_WORK="${CI_WORK:-$HOME/.cache/penfii-ci}"
mkdir -p "$CI_WORK" "$RECORDS"
# One run at a time: the clone path is fixed so that Cargo's build caches (keyed by the source path) stay valid.
exec 9> "$CI_WORK/lock"
flock -n 9 || { echo "another local CI run is in progress ($CI_WORK/lock)" >&2; exit 1; }
RUN="$CI_WORK/run"
SRC="$CI_WORK/src"
LOGS="$RECORDS/$COMMIT"
rm -rf "$LOGS" "$RECORDS/$COMMIT.json" "$RUN" "$SRC"
mkdir -p "$LOGS" "$RUN"
cleanup() { rm -rf "$RUN" "$SRC"; }
trap cleanup EXIT

echo "local CI: commit $COMMIT tree $TREE"
git clone -q --no-checkout "$ROOT" "$SRC"
git -C "$SRC" checkout -q --detach "$COMMIT"
# gitleaks scans the clone's history: it must hold every commit of this repository's branches and tags.
(( $(git -C "$SRC" rev-list --count --all) >= $(git -C "$ROOT" rev-list --count --branches --tags) )) ||
  { echo "the clone does not hold the whole history" >&2; exit 1; }
KEY="$(cd "$SRC/server" && cat Cargo.lock rust-toolchain.toml | sha256sum)"
if [[ "$(cat "$CI_WORK/build.key" 2>/dev/null)" != "$KEY" ]]; then
  rm -rf "$CI_WORK"/build-{quick,shard-1,shard-2}
  echo "$KEY" > "$CI_WORK/build.key"
fi
# Each Cargo user has its own target directory: Cargo locks a target directory for the whole command, which would run
# the shards one after the other.
export COMMIT NPM_CACHE="$CI_WORK/npm" CARGO_TARGET_DIR="$CI_WORK/build-quick" CARGO_INCREMENTAL=0
mkdir -p "$NPM_CACHE"
STARTED="$(date -u +%FT%TZ)"

# CPUs: shard 1, shard 2 and client-check get 4 each, like a GitHub runner; the rest get what is left.
ncpu="$(nproc)"
if ((ncpu >= 16)); then
  CPU_SHARD1=0-3 CPU_SHARD2=4-7 CPU_CLIENT=8-11 CPU_REST="12-$((ncpu - 1))"
else
  CPU_SHARD1="0-$((ncpu - 1))" CPU_SHARD2="$CPU_SHARD1" CPU_CLIENT="$CPU_SHARD1" CPU_REST="$CPU_SHARD1"
fi

wanted() { local j; for j in "${JOBS[@]}"; do [[ "$j" == "$1" ]] && return 0; done; return 1; }

# run NAME CPUS COMMAND...: runs a job in the clone, logs it and writes NAME.result (exit code) and NAME.seconds.
run() {
  local name="$1" cpus="$2" start code
  shift 2
  wanted "$name" || return 0
  start=$SECONDS
  echo "[$(date +%T)] start $name"
  set +e
  (cd "$SRC" && taskset -c "$cpus" timeout 45m "$@") > "$LOGS/$name.log" 2>&1
  code=$?
  set -e
  echo "$code" > "$LOGS/$name.result"
  echo $((SECONDS - start)) > "$LOGS/$name.seconds"
  echo "[$(date +%T)] $( ((code == 0)) && echo pass || echo "FAIL ($code)") $name ($((SECONDS - start)) s)"
}

PROOFS="$RUN/proofs"
BUNDLE="$RUN/ci-images"
SUPPLY="$LOGS/supply-chain"
mkdir -p "$PROOFS" "$SUPPLY"

# The test binaries are built once with every CPU, so the shards' 4 CPUs time the tests, not the compiler.
if wanted server-test-shard-1 || wanted server-test-shard-2; then
  JOBS+=(server-test-build)
  CARGO_TARGET_DIR="$CI_WORK/build-shard-1" run server-test-build "0-$((ncpu - 1))" bash -c \
    'cd server && rustup toolchain install >/dev/null && SQLX_OFFLINE=true cargo test --locked --no-run &&
     rm -rf "$CARGO_TARGET_DIR/../build-shard-2" && cp -a "$CARGO_TARGET_DIR" "$CARGO_TARGET_DIR/../build-shard-2"'
fi

shard() {
  CARGO_TARGET_DIR="$CI_WORK/build-shard-$1" \
    run "server-test-shard-$1" "$2" scripts/ci/server-test-shard.sh "$1" "$PROOFS/integration-proof-$COMMIT-$1"
}
if [[ ! -f "$LOGS/server-test-build.result" || "$(cat "$LOGS/server-test-build.result")" == 0 ]]; then
  shard 1 "$CPU_SHARD1" &
  shard 2 "$CPU_SHARD2" &
fi
run client-check "$CPU_CLIENT" scripts/ci/client-check.sh &
(
  run server-quick "$CPU_REST" scripts/ci/server-quick.sh
  run server-deny "$CPU_REST" scripts/ci/server-deny.sh
  run contract "$CPU_REST" scripts/ci/contract.sh
  run client-audit "$CPU_REST" scripts/ci/client-audit.sh
  run gitleaks "$CPU_REST" scripts/ci/gitleaks.sh
  run docker "$CPU_REST" scripts/ci/docker.sh "$BUNDLE"
  # Like the workflow, the supply-chain job needs a successful docker job.
  if [[ "$(cat "$LOGS/docker.result" 2>/dev/null)" == 0 ]]; then
    run supply-chain "$CPU_REST" scripts/ci/supply-chain.sh sbom "$BUNDLE" "$SUPPLY"
    if [[ "$(cat "$LOGS/supply-chain.result" 2>/dev/null)" == 0 ]]; then
      run supply-chain-scan "$CPU_REST" scripts/ci/supply-chain.sh scan "$SUPPLY"
    fi
  fi
) &
wait

# server-test: both shards passed and together ran every test once (the workflow's gate job).
if wanted server-test; then
  if [[ "$(cat "$LOGS/server-test-shard-1.result" 2>/dev/null)" == 0 && "$(cat "$LOGS/server-test-shard-2.result" 2>/dev/null)" == 0 ]]; then
    run server-test "$CPU_REST" scripts/ci/server-test-proofs.sh "$PROOFS"
  else
    echo "shards did not both pass" > "$LOGS/server-test.log"; echo 1 > "$LOGS/server-test.result"; echo 0 > "$LOGS/server-test.seconds"
  fi
fi

FINISHED="$(date -u +%FT%TZ)"
NODE_IMAGE="$(source "$SRC/scripts/ci/common.sh" >/dev/null; echo "$NODE_IMAGE")"
export LOGS RECORD="$RECORDS/$COMMIT.json" COMMIT TREE STARTED FINISHED PARTIAL NODE_IMAGE CPU_SHARD1 CPU_SHARD2 CPU_CLIENT CPU_REST \
  RUSTC="$(cd "$SRC/server" && rustc --version)" DOCKER_VERSION="$(docker version --format '{{.Server.Version}}')" \
  MEMORY="$(free -h | awk '/^Mem:/{print $2}')" REPORT_ONLY_JOBS="${REPORT_ONLY[*]}"
python3 -I - "${JOBS[@]}" <<'PY'
import json, os, platform, sys
e = os.environ
jobs, report_only = sys.argv[1:], e["REPORT_ONLY_JOBS"].split()
record = {"commit": e["COMMIT"], "tree": e["TREE"], "started": e["STARTED"], "finished": e["FINISHED"],
          "partial": e["PARTIAL"] == "true",
          "conditions": {"os": platform.platform(), "cpus": os.cpu_count(), "memory": e["MEMORY"],
                         "docker": e["DOCKER_VERSION"], "rust": e["RUSTC"], "node": e["NODE_IMAGE"],
                         "rust_test_threads": 4, "vitest_workers": 2,
                         "cpu_sets": {"server-test-shard-1": e["CPU_SHARD1"], "server-test-shard-2": e["CPU_SHARD2"],
                                      "client-check": e["CPU_CLIENT"], "other jobs": e["CPU_REST"]}},
          "jobs": {}}
ok = True
for name in jobs:
    try:
        code = int(open(f"{e['LOGS']}/{name}.result").read())
        seconds = int(open(f"{e['LOGS']}/{name}.seconds").read())
        result = "pass" if code == 0 else ("report-failed" if name in report_only else "fail")
    except FileNotFoundError:
        code, seconds, result = None, 0, "not-run"
    if result in ("fail", "not-run") and name not in report_only:
        ok = False
    record["jobs"][name] = {"result": result, "exit": code, "seconds": seconds}
record["result"] = "pass" if ok else "fail"
json.dump(record, open(e["RECORD"], "w"), indent=2)
PY
echo
status "$COMMIT" || { "$ROOT/scripts/ci/hub-limit.sh" "$LOGS"; echo "local CI: FAIL (logs: $LOGS)" >&2; exit 1; }
