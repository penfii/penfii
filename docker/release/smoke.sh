#!/usr/bin/env bash
# Install and data checks for an unpacked install directory (the release ZIP's penfii/ directory) or for any
# directory that holds a compose.yaml and a .env, in its OWN Compose project, so it never touches another stack.
#
#   docker/release/smoke.sh env     DIR    write DIR/.env from .env.example with generated secrets (test values)
#   docker/release/smoke.sh up      DIR    pull (unless NO_PULL=1), start, wait until healthy
#   docker/release/smoke.sh seed    DIR    bootstrap the owner, sign in, make a team, project, ticket and an uploaded
#                                          file; the ids and the file's SHA-256 are written to DIR/smoke-state.json
#   docker/release/smoke.sh check   DIR    sign in again and compare everything seed made (ticket, project, file bytes)
#   docker/release/smoke.sh web     DIR    the web container answers the app shell and proxies /v1 to core-api
#   docker/release/smoke.sh restart DIR    stop and start every container (volumes kept), wait until healthy
#   docker/release/smoke.sh rehearse DIR   back up, restore, verify and remove a seeded ZIP install's rehearsal
#   docker/release/smoke.sh doctor  DIR    `admin-cli doctor` on the healthy stack, then with postgres and with core-api
#                                          stopped (both are started again); /status is not on the public port
#   docker/release/smoke.sh backup  DIR    `scripts/backup-run.sh`: a backup, --check, --rehearse, what `doctor` and
#                                          `files-verify` then say, and a failed run with the object store stopped.
#                                          With `age` installed, also the encrypted copy, decrypted and verified.
#   docker/release/smoke.sh restore DIR    back up a seeded ZIP install, stop it, restore into an empty project with
#                                          `scripts/restore.sh` under another public address, `check` there, remove
#                                          that project and start the source again; the refusals are checked first
#   docker/release/smoke.sh upgrade OLD_DIR NEW_DIR
#                                          OLD_DIR: the unpacked ZIP of the previous release, NEW_DIR: of this one.
#                                          Install and seed the old one, back it up, start the new one on the same
#                                          volumes, `check`, collation and unique indexes, then the way back: that
#                                          backup restored into the old release. SMOKE_IMAGE_PREFIX: the new images'.
#   docker/release/smoke.sh down    DIR    stop; with PURGE=1 also delete THIS project's volumes
#
# Settings (environment): SMOKE_PROJECT (Compose project, default penfii-smoke), SMOKE_PORT (default 18081, on
# 127.0.0.1), SMOKE_SUBNET (frontend network range, default 172.29.251.0/24), SMOKE_DATA_SUBNET (data network range,
# default 172.29.253.0/26; `env` writes it to DIR/smoke-networks.yaml, which every later command adds to the Compose
# files, and `rehearse` gives to the backup tools as SOURCE_COMPOSE_FILES), and for `rehearse` SMOKE_REHEARSAL_PROJECT (default <project>-rehearsal), SMOKE_REHEARSAL_PORT (18082),
# SMOKE_REHEARSAL_SUBNET (frontend, 172.29.252.0/24), SMOKE_REHEARSAL_DATA_SUBNET (data, 172.29.253.64/26) and
# SMOKE_REHEARSAL_EDGE_SUBNET (the rehearsal's published-port network, 172.29.253.128/26). Left to
# Docker, each network without a range takes a whole /16 of the daemon's pools (about 30 in all) and a few stacks next
# to each other end in "all predefined address pools have been fully subnetted". The defaults all lie in 172.29.0.0/16,
# apart from the install's own default (172.29.240.0/24) and from the E2E launcher's pools (172.30.0.0/16 and
# 172.28.0.0/16, client/apps/e2e/networks.sh), so every smoke stack uses that one /16 of the pools and nothing else.
# The owner is smoke-owner@example.test; the password is generated into DIR/.env-secrets. Test values only: nothing
# here is for a real installation.
set -euo pipefail
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d'; exit 2; }
if [ "${1:-}" = upgrade ]; then
  [ "$#" -eq 3 ] || usage
  NEW="$(cd "$3" && pwd)"
elif [ "${1:-}" = gone ]; then
  [ "$#" -eq 3 ] || usage
  ID="$3"
else
  [ "$#" -eq 2 ] || usage
fi
CMD="$1"; DIR="$(cd "$2" && pwd)"
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/smoke.sh"
P="${SMOKE_PROJECT:-penfii-smoke}"; PORT="${SMOKE_PORT:-18081}"; SUBNET="${SMOKE_SUBNET:-172.29.251.0/24}"; DATA_SUBNET="${SMOKE_DATA_SUBNET:-172.29.253.0/26}"
URL="${SMOKE_URL:-http://127.0.0.1:$PORT}"
NETWORKS="$DIR/smoke-networks.yaml"
# The data network's range is not a setting of the install's compose.yaml (its default is left to Docker, as it is for a
# customer), so the smoke stack adds it in a second file that `env` wrote.
dc() {
  local -a files=(-f "$DIR/compose.yaml")
  [ ! -f "$NETWORKS" ] || files+=(-f "$NETWORKS")
  docker compose -p "$P" --env-file "$DIR/.env" "${files[@]}" "$@"
}
die() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }
rnd() { python3 -I -c 'import secrets,string;print("".join(secrets.choice(string.ascii_letters+string.digits) for _ in range(24)))'; }
OWNER=smoke-owner@example.test
JAR="$DIR/.smoke-cookies"

api() { # METHOD PATH [JSON]  -> body on stdout, fails on a non-2xx answer
  local m="$1" path="$2" body="${3:-}" out code
  out="$(mktemp)"
  code="$(curl -sS -o "$out" -w '%{http_code}' -b "$JAR" -c "$JAR" -X "$m" "$URL$path" \
    -H 'X-Penfii-Client: 1' -H "Idempotency-Key: $(python3 -I -c 'import uuid;print(uuid.uuid4())')" \
    ${body:+-H 'Content-Type: application/json' --data "$body"})"
  if [[ "$code" != 2* ]]; then echo "FAIL: $m $path -> $code: $(head -c 300 "$out")" >&2; rm -f "$out"; return 1; fi
  cat "$out"; rm -f "$out"
}
jget() { python3 -I -c 'import json,sys;d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d=d[int(k)] if k.isdigit() else d[k]
print(d)' "$1"; }
login() {
  : > "$JAR"
  api POST /v1/session/login "$(python3 -I -c 'import json,sys;print(json.dumps({"email":sys.argv[1],"password":sys.argv[2]}))' "$OWNER" "$(cat "$DIR/.env-secrets")")" >/dev/null
}

# source_services and explain_source_change: what the rehearsal compares and prints when the source changed.
# shellcheck source=docker/release/smoke-diagnose.sh
source "$(dirname "${BASH_SOURCE[0]}")/smoke-diagnose.sh"

check_online_backup() {
  local work="$1" online="$1/online" rc=0
  # Delete the published avatar through the API after pg_dump returns, before the live archive.
  # This updates an existing user row and removes its old key without deleting a database row.
  cat > "$work/after-dump.sh" <<'BASH'
docker() {
  command docker "$@" || return
  if [[ " $* " == *" pg_dump "* ]]; then
    curl -fsS -X DELETE -b "$SMOKE_COOKIE_JAR" -H 'X-Penfii-Client: 1' "$SMOKE_SOURCE_URL/v1/me/avatar" >/dev/null
  fi
}
BASH
  BASH_ENV="$work/after-dump.sh" SMOKE_COOKIE_JAR="$JAR" SMOKE_SOURCE_URL="$URL" \
    "$DIR/scripts/backup.sh" --online "$online" || rc=$?
  [ "$rc" = 2 ] && [ -s "$online/BEST-EFFORT.sha256" ] && [ ! -e "$online/SHA256SUMS" ] &&
    grep -qx 'backup_class best-effort' "$online/manifest.txt" || die "online backup class"
  grep -q '^users/[^/]*/avatars/' "$online/object-references.txt" || die "online inventory lost the snapshot avatar"
  [ "$(api GET /v1/me | jget hasAvatar)" = False ] || die "the avatar deletion hook did not run"
  ok "online backup kept the snapshot references and reported best-effort after a same-row-count delete"
}

retire_rehearsal_upload() {
  local backup="$1" file="$2" state="$1/rehearsal" key output
  key="$(awk -v file="/$file/" 'index($1, file) {print $1}' "$backup/object-references.txt")"
  [ -n "$key" ] || die "unattached fixture is missing from the backup"
  local -a s3=(docker compose -p "$REHEARSAL_PROJECT" -f "$state/compose.yaml" -f "$state/isolation.yaml"
    --env-file "$backup/source.env" --env-file "$state/rehearsal.env" run --rm --no-deps -T minio-setup mc)

  curl -fsS -X DELETE -b "$JAR" -H 'X-Penfii-Client: 1' \
    "http://127.0.0.1:$REHEARSAL_PORT/v1/files/$file"
  # Finish the storage deletion even if the consumer has not claimed it yet.
  if ! output="$("${s3[@]}" rm --force "local/penfii/$key" 2>&1)" &&
      ! grep -Fq 'Object does not exist' <<< "$output"; then
    echo "$output" >&2
    die "could not remove the retired rehearsal object"
  fi
  if output="$("${s3[@]}" stat "local/penfii/$key" 2>&1)" ||
      ! grep -Fq 'Object does not exist' <<< "$output"; then
    die "could not confirm that the retired rehearsal object is absent"
  fi
}

# What the backup tools read, for `rehearse` and `backup`.
backup_tool_env() {
  export SOURCE_PROJECT="$P"
  export SOURCE_ENV="$DIR/.env"
  # The backup tools read the source with the same Compose files: from compose.yaml alone, Compose 2 sees the pinned
  # data network as changed, and its `run` stops the stack and recreates that network.
  if [ -f "$NETWORKS" ]; then export SOURCE_COMPOSE_FILES="$NETWORKS"; fi
  export REHEARSAL_PROJECT="${SMOKE_REHEARSAL_PROJECT:-$P-rehearsal}"
  export REHEARSAL_PORT="${SMOKE_REHEARSAL_PORT:-18082}"
  export REHEARSAL_SUBNET="${SMOKE_REHEARSAL_SUBNET:-172.29.252.0/24}"
  export REHEARSAL_DATA_SUBNET="${SMOKE_REHEARSAL_DATA_SUBNET:-172.29.253.64/26}"
  export REHEARSAL_EDGE_SUBNET="${SMOKE_REHEARSAL_EDGE_SUBNET:-172.29.253.128/26}"
}

rehearse() (
  umask 077
  local work copy backup script before after window marker
  work="$(mktemp -d)"
  backup="$work/backup"
  copy="$work/install"
  script="$copy/scripts/restore-rehearsal.sh"
  backup_tool_env
  marker="${REHEARSAL_PROJECT}_rehearsal-marker"
  cleanup_rehearsal() {
    local rc=$?
    if [ -f "$backup/rehearsal/token" ] &&
        [ "$(docker volume inspect -f '{{index .Labels "org.penfii.restore-rehearsal"}}' "$marker" 2>/dev/null)" = "$(cat "$backup/rehearsal/token")" ]; then
      "$script" down "$backup" || echo "could not clean up rehearsal project $REHEARSAL_PROJECT" >&2
    fi
    rm -r -- "$work" || echo "could not remove smoke files in $work" >&2
    return "$rc"
  }
  trap cleanup_rehearsal EXIT

  login
  printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII=' |
    base64 -d > "$work/avatar.png"
  curl -fsS -X PUT -b "$JAR" -H 'X-Penfii-Client: 1' -H 'Content-Type: image/png' \
    --data-binary "@$work/avatar.png" "$URL/v1/me/avatar"
  local ws unattached
  ws="$(api GET /v1/workspaces | jget 0.id)"
  unattached="$(api POST /v1/workspaces/$ws/files '{"filename":"draft.txt","byteSize":5}' | jget id)"
  curl -fsS -X PUT -b "$JAR" -H 'X-Penfii-Client: 1' -H 'Content-Type: text/plain' \
    --data-binary draft "$URL/v1/files/$unattached/content"
  (cd "$DIR" && scripts/backup.sh --pause "$backup")
  grep -qx 'backup_class consistent' "$backup/manifest.txt" || die "paused backup class"
  grep -q '^users/[^/]*/avatars/' "$backup/object-hashes.txt" || die "paused backup did not hash the avatar"
  [ "$(stat -c %a "$backup")" = 700 ] || die "backup directory permissions"
  [ -z "$(find "$backup" -type f ! -perm 600 -print)" ] || die "backup file permissions"

  window="$(date +%s)"
  before="$(source_services)"
  check_online_backup "$work"

  # Reproduce a copied install where the caller can read setup.sh and a non-root job cannot.
  mkdir -p "$copy/minio"
  cp "$DIR/compose.yaml" "$copy/"
  cp -r "$DIR/scripts" "$copy/"
  cat "$DIR/minio/setup.sh" > "$copy/minio/setup.sh"
  (
    cd "$copy"
    scripts/restore-rehearsal.sh restore "$backup"
    local state="$backup/rehearsal"
    docker compose -p "$REHEARSAL_PROJECT" -f "$state/compose.yaml" -f "$state/isolation.yaml" \
      --env-file "$backup/source.env" --env-file "$state/rehearsal.env" \
      run --rm --no-deps -T --user 65534:65534 minio-setup
    retire_rehearsal_upload "$backup" "$unattached"
    scripts/restore-rehearsal.sh verify "$backup"
    grep -qx 'backup class: consistent' "$backup/verify.txt" || die "rehearsal verification class"
    if grep -Fq 'differ from the backup' "$backup/verify.txt"; then die "rehearsal image differs from the backup"; fi
    ok "verification used the pre-start hashes after retirement of an unattached upload"
    scripts/restore-rehearsal.sh down "$backup"
  )
  [ -z "$(docker volume ls -q --filter "name=^${REHEARSAL_PROJECT}_")" ] || die "rehearsal volumes remain"
  after="$(source_services)"
  if [ "$after" != "$before" ]; then
    explain_source_change "$before" "$after" "$window"
    die "source containers or mounts changed during the rehearsal"
  fi
  [ "$(curl -fsS -o /dev/null -w '%{http_code}' "$URL/readyz")" = 200 ] || die "source is no longer ready"
  ok "ZIP backup, isolated restore, non-root setup, verification and cleanup; source services unchanged"
)

# doctor_run EXPECTED_STATUS 'python expression over `status` (check id to status) and `rc`'
doctor_run() {
  local out rc=0 started=$SECONDS
  out="$(dc run --rm --no-deps -T admin-cli doctor --json)" || rc=$?
  [ $((SECONDS - started)) -le 30 ] || die "doctor took more than 30 s"
  python3 -I -c 'import json,sys
report, rc = json.loads(sys.argv[1]), int(sys.argv[2])
status = {c["id"]: c["status"] for c in report["checks"]}
order = "database schema collation api storage search disk deliveries mail push background backup files config".split()
assert list(status) == order, list(status)
assert eval(sys.argv[3]), (rc, status)' "$out" "$rc" "$1" || die "doctor: $out"
}

doctor() {
  # Nothing fails on a new install, and only the backup that was never made warns. The disk is the machine's, not the
  # install's: it may warn too.
  doctor_run 'all(s in ("ok", "skip") or (i in ("disk", "backup") and s == "warn") for i, s in status.items()) and status["backup"] == "warn" and rc == 3'
  ok "doctor on the healthy stack"
  local body
  body="$(curl -sS -f "$URL/status")" || die "GET /status"
  ! grep -q 'openSockets' <<< "$body" || die "the operator status is served on the public port"
  ok "/status is not on the public port"
  dc stop postgres
  doctor_run 'rc == 4 and status["database"] == "fail" and status["schema"] == "skip" and status["storage"] == "ok"'
  ok "doctor without postgres"
  dc up -d --wait --wait-timeout 300
  dc stop core-api
  doctor_run 'rc == 4 and status["api"] == "fail" and status["database"] == "ok" and status["storage"] == "ok" and status["search"] == "ok"'
  ok "doctor without core-api"
  dc up -d --wait --wait-timeout 300
}

# backup_value FIELD: a value of the `backup` check of `doctor`.
backup_value() {
  dc run --rm --no-deps -T admin-cli doctor --json | python3 -I -c 'import json,sys
print([c for c in json.load(sys.stdin)["checks"] if c["id"] == "backup"][0]["values"].get(sys.argv[1], ""))' "$1" || true
}

backups() (
  umask 077
  local work parent last newest rc=0
  work="$(mktemp -d)"
  parent="$work/backups"
  mkdir "$parent"
  backup_tool_env
  trap 'rm -rf -- "$work"; dc up -d --wait --wait-timeout 300 >/dev/null 2>&1 || true' EXIT
  if command -v age >/dev/null && command -v age-keygen >/dev/null; then
    age-keygen -o "$work/key" 2>/dev/null
    BACKUP_AGE_RECIPIENT="$(age-keygen -y "$work/key")"
    export BACKUP_AGE_RECIPIENT BACKUP_OFFSITE_DIR="$work/offsite"
    mkdir "$BACKUP_OFFSITE_DIR"
  else
    echo "skipped: age is not installed, so the encrypted copy is not checked"
    # On GitHub the run's summary shows it, not only the step's log.
    [ -z "${GITHUB_ACTIONS:-}" ] || echo "::warning::age is not installed: the encrypted backup copy was not checked"
  fi

  (cd "$DIR" && BACKUP_KEEP=1 scripts/backup-run.sh "$parent")
  (cd "$DIR" && scripts/backup-run.sh --check "$parent" --max-age-hours 26)
  (cd "$DIR" && scripts/backup-run.sh --rehearse "$parent")
  dc run --rm --no-deps -T admin-cli files-verify
  doctor_run 'status["backup"] == "ok" and status["files"] == "ok"'
  [ -n "$(backup_value lastRehearsalAt)" ] || die "doctor does not show the rehearsal"
  last="$(backup_value lastSuccessAt)"
  [ -n "$last" ] || die "doctor does not show the backup"
  ok "backup, --check and --rehearse succeeded, and doctor shows both times"

  if [ -n "${BACKUP_OFFSITE_DIR:-}" ]; then
    newest="$(ls "$BACKUP_OFFSITE_DIR" | grep '\.tar\.age$' | tail -n 1)"
    mkdir "$work/decrypted"
    age -d -i "$work/key" "$BACKUP_OFFSITE_DIR/$newest" | tar -C "$work/decrypted" -xf -
    local copy="$work/decrypted/${newest%.tar.age}"
    (cd "$DIR" && scripts/restore-rehearsal.sh restore "$copy")
    (cd "$DIR" && scripts/restore-rehearsal.sh verify "$copy") || rc=$?
    (cd "$DIR" && scripts/restore-rehearsal.sh down "$copy")
    [ "$rc" = 0 ] || die "the decrypted copy did not verify"
    ok "the encrypted copy decrypts to a backup that restores and verifies"
  fi

  dc stop minio
  rc=0
  (cd "$DIR" && scripts/backup-run.sh "$parent") || rc=$?
  [ "$rc" = 1 ] || die "a backup with the object store stopped exited $rc"
  doctor_run 'status["backup"] == "fail"'
  [ "$(backup_value lastSuccessAt)" = "$last" ] || die "a failed backup moved the last success"
  ok "a failed backup is recorded as failed and keeps the last success"
)

# `restore.sh`, the way a move to another host uses it: the source stopped, an empty project, another address.
restored() (
  umask 077
  local work backup copy rc=0
  work="$(mktemp -d)"; backup="$work/backup"; copy="$work/install"
  local target="$P-restored" url="http://localhost:$PORT"
  cleanup_restored() {
    local code=$?
    if [ -f "$copy/.env" ]; then
      docker compose -p "$target" --env-file "$copy/.env" -f "$copy/compose.yaml" down -v >/dev/null 2>&1 || true
    fi
    rm -r -- "$work" || true
    return "$code"
  }
  trap cleanup_restored EXIT
  backup_tool_env
  # A ticket that is in the backup and is erased for good afterwards must not come back with the restore.
  login
  local gone
  gone="$(api POST "/v1/projects/$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["project"])' "$DIR/smoke-state.json")/tickets" \
    '{"title":"Smoke erased ticket","hierarchyKind":"TASK"}' | jget id)"
  (cd "$DIR" && scripts/backup.sh --pause "$backup")
  api POST "/v1/tickets/$gone/commands/trash" '{}' >/dev/null
  api POST "/v1/tickets/$gone/commands/purge" '{}' >/dev/null
  dc run --rm --no-deps -T admin-cli erasures export > "$work/erasures.jsonl"
  grep -q "$gone" "$work/erasures.jsonl" || die "the erasure list does not name the purged ticket"
  mkdir "$copy"
  cp -rp "$DIR/compose.yaml" "$DIR/minio" "$DIR/scripts" "$copy/"   # -p: the setup job is not root
  [ ! -f "$NETWORKS" ] || export RESTORE_COMPOSE_FILES="$NETWORKS"

  ! RESTORE_PROJECT="$target" "$copy/scripts/restore.sh" --no-erasures "$backup" >/dev/null 2>&1 || die "restore without --source-stopped"
  ! RESTORE_PROJECT="$target" "$copy/scripts/restore.sh" --source-stopped "$backup" >/dev/null 2>&1 || die "restore without an erasure list"
  ! RESTORE_PROJECT="$P" "$copy/scripts/restore.sh" --source-stopped --no-erasures "$backup" >/dev/null 2>&1 ||
    die "restore into a project that has data"
  [ ! -e "$copy/.env" ] || die "a refused restore wrote .env"
  [ -z "$(docker volume ls -q --filter "name=^${target}_")" ] || die "a refused restore made volumes"
  ok "restore refuses without --source-stopped, without an erasure list and into a project that is not empty"

  dc down
  RESTORE_PROJECT="$target" "$copy/scripts/restore.sh" --source-stopped --erasures "$work/erasures.jsonl" --public-url "$url" "$backup" || rc=$?
  [ "$rc" = 0 ] || die "restore.sh exited $rc"
  cp "$DIR/.env-secrets" "$DIR/smoke-state.json" "$copy/"
  [ ! -f "$NETWORKS" ] || cp "$NETWORKS" "$copy/"
  SMOKE_PROJECT="$target" SMOKE_URL="$url" "$SELF" check "$copy"
  SMOKE_PROJECT="$target" SMOKE_URL="$url" "$SELF" gone "$copy" "$gone"
  [ "$(docker compose -p "$target" --env-file "$copy/.env" -f "$copy/compose.yaml" exec -T postgres psql -U penfii -d penfii -Atc \
    "SELECT bool_and(change_floor > 1::bigint << 40) FROM penfii.projects")" = t ] || die "the change numbers go on from the backup"
  ok "restored into an empty project under $url, the erased ticket stayed erased, and change numbers are new"
  docker compose -p "$target" --env-file "$copy/.env" -f "$copy/compose.yaml" down -v
  dc up -d --wait --wait-timeout 300
)

psql_dc() { dc exec -T postgres psql -X -U penfii -d penfii -v ON_ERROR_STOP=1 -qAt -c "$1"; }

# The three databases carry the version of the library in this image, the unique indexes hold what they should, and a
# second row with an existing Korean or English unique value is refused.
collation_checks() {
  local bad out
  bad="$(psql_dc "SELECT datname FROM pg_database WHERE datname IN ('penfii','postgres','template1')
    AND datcollversion IS DISTINCT FROM pg_database_collation_actual_version(oid)")"
  [ -z "$bad" ] || die "collation version differs: $bad"
  psql_dc "CREATE EXTENSION amcheck" >/dev/null
  psql_dc "SELECT bt_index_check(i.indexrelid::regclass, true, checkunique => true) FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am a ON a.oid = c.relam JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE a.amname = 'btree' AND n.nspname = 'penfii'" >/dev/null || die "an index fails amcheck"
  psql_dc "DROP EXTENSION amcheck" >/dev/null
  local table row
  for table in "users:email = '$OWNER'" "favorite_folders:name = '즐겨찾기 Smoke'"; do
    row="${table#*:}"; table="${table%%:*}"
    [ "$(psql_dc "SELECT count(*) FROM penfii.$table WHERE $row")" = 1 ] || die "$table: no row to repeat"
    out="$(psql_dc "INSERT INTO penfii.$table SELECT (jsonb_populate_record(t, jsonb_build_object('id', gen_random_uuid()))).*
      FROM penfii.$table t WHERE $row" 2>&1)" && die "$table accepted a duplicate"
    grep -q 'unique constraint' <<< "$out" || die "$table refused for another reason: $out"
  done
  ok "collation versions agree, indexes pass amcheck, duplicates are refused"
}

upgrade() (
  umask 077
  local work backup
  work="$(mktemp -d)"; backup="$work/backup"
  export SMOKE_PROJECT="$P" SMOKE_PORT="$PORT"
  "$SELF" env "$DIR"
  printf 'PENFII_MCP_ENABLED=0\n' >> "$DIR/.env"
  "$SELF" up "$DIR"; "$SELF" seed "$DIR"
  login
  api POST "/v1/workspaces/$(api GET /v1/workspaces | jget 0.id)/favorite-folders" '{"name":"즐겨찾기 Smoke"}' >/dev/null
  "$SELF" check "$DIR"
  backup_tool_env
  cleanup_upgrade() {
    local code=$?
    [ ! -d "$backup/rehearsal" ] || "$DIR/scripts/restore-rehearsal.sh" down "$backup" || true
    rm -r -- "$work" || true
    return "$code"
  }
  trap cleanup_upgrade EXIT
  (cd "$DIR" && scripts/backup.sh --pause "$backup")
  dc down

  cp "$DIR/.env" "$DIR/.env-secrets" "$DIR/smoke-state.json" "$NEW/"
  cp "$NETWORKS" "$NEW/"
  [ -z "${SMOKE_IMAGE_PREFIX:-}" ] || printf 'PENFII_IMAGE_PREFIX=%s\n' "$SMOKE_IMAGE_PREFIX" >> "$NEW/.env"
  "$SELF" up "$NEW"; "$SELF" check "$NEW"; "$SELF" web "$NEW"
  local old="$DIR"
  DIR="$NEW" NETWORKS="$NEW/smoke-networks.yaml"
  doctor_run 'all(status[i] == "ok" for i in ("schema", "collation", "api", "database", "storage"))'
  collation_checks
  ok "upgraded"

  # Going back is a restore of the old backup by the old release; the upgraded volumes are not reused.
  "$old/scripts/restore-rehearsal.sh" restore "$backup"
  "$old/scripts/restore-rehearsal.sh" verify "$backup"
  # `verify` compares counts and hashes; this reads the content back through the previous release itself.
  SMOKE_URL="http://127.0.0.1:$REHEARSAL_PORT" "$SELF" check "$old"
  "$old/scripts/restore-rehearsal.sh" down "$backup"
  ok "the pre-upgrade backup restores into the previous release"
)

case "$CMD" in
  env)
    [ -f "$DIR/.env.example" ] || die "no .env.example in $DIR"
    [ ! -e "$DIR/.env" ] || die "$DIR/.env exists; refusing to overwrite"
    umask 077
    pw="$(rnd)"; printf '%s' "Smoke-${pw}-Pw1" > "$DIR/.env-secrets"
    cp "$DIR/.env.example" "$DIR/.env"
    for k in POSTGRES_PASSWORD PENFII_DB_OWNER_PASSWORD PENFII_DB_RUNTIME_PASSWORD PENFII_S3_SECRET_KEY PENFII_S3_APP_SECRET_KEY; do
      sed -i "s/^$k=CHANGE_ME/$k=$(rnd)/" "$DIR/.env"
    done
    sed -i "s/^PENFII_S3_ACCESS_KEY=CHANGE_ME/PENFII_S3_ACCESS_KEY=root$(rnd)/; s/^PENFII_S3_APP_ACCESS_KEY=CHANGE_ME/PENFII_S3_APP_ACCESS_KEY=app$(rnd)/" "$DIR/.env"
    sed -i "s#^PENFII_HTTP_PORT=.*#PENFII_HTTP_PORT=$PORT#; s#^PENFII_PUBLIC_URL=.*#PENFII_PUBLIC_URL=$URL#" "$DIR/.env"
    printf '\nPENFII_FRONTEND_SUBNET=%s\n' "$SUBNET" >> "$DIR/.env"
    if [ -f "$DIR/compose.data-subnet.yaml" ]; then
      printf 'PENFII_DATA_SUBNET=%s\n' "$DATA_SUBNET" >> "$DIR/.env"
      cp "$DIR/compose.data-subnet.yaml" "$NETWORKS"
    else
      printf 'networks:\n  data:\n    ipam:\n      config:\n        - subnet: %s\n' "$DATA_SUBNET" > "$NETWORKS"
    fi
    ! grep -q '^[^#]*CHANGE_ME' "$DIR/.env" || die "a CHANGE_ME is left in .env"
    ok ".env written (project $P, $URL, frontend subnet $SUBNET, data subnet $DATA_SUBNET)";;
  up)
    [ "${NO_PULL:-0}" = 1 ] || dc pull --quiet
    dc up -d --wait --wait-timeout 300
    dc ps --all --format '{{.Service}} {{.State}} {{.Health}} exit={{.ExitCode}}'
    for j in db-setup minio-setup; do
      [ "$(dc ps --all --format '{{.Service}} {{.ExitCode}}' | awk -v s=$j '$1==s{print $2}')" = 0 ] || die "$j did not exit 0"
    done
    ok "stack is up; db-setup and minio-setup exited 0";;
  seed)
    printf '%s' "$(cat "$DIR/.env-secrets")" | dc run --rm -T admin-cli bootstrap --email "$OWNER" --display-name "Smoke Owner" \
      --workspace-name "Smoke WS" --time-zone Asia/Seoul --password-stdin >/dev/null
    ok "bootstrap"
    login; ok "login"
    me="$(api GET /v1/me)"; uid="$(echo "$me" | jget id)"
    ws="$(api GET /v1/workspaces | jget 0.id)"
    team="$(api POST /v1/workspaces/$ws/teams "{\"name\":\"Smoke Team\",\"members\":[{\"userId\":\"$uid\",\"role\":\"MANAGER\"}]}" | jget id)" || die "team"
    proj="$(api POST /v1/workspaces/$ws/projects "{\"name\":\"Smoke Project\",\"teamIds\":[\"$team\"]}")"; pid="$(echo "$proj" | jget id)"
    ok "project $(echo "$proj" | jget ticketPrefix)"
    tk="$(api POST /v1/projects/$pid/tickets '{"title":"Smoke ticket","hierarchyKind":"TASK"}')"; tid="$(echo "$tk" | jget id)"
    ok "ticket $(echo "$tk" | jget key)"
    f="$DIR/.smoke-upload.bin"; head -c 300000 /dev/urandom > "$f"; sum="$(sha256sum "$f" | cut -d' ' -f1)"
    up="$(api POST /v1/workspaces/$ws/files "{\"filename\":\"smoke.bin\",\"byteSize\":300000}")"; fid="$(echo "$up" | jget id)"
    curl -sS -f -b "$JAR" -X PUT "$URL/v1/files/$fid/content" -H 'X-Penfii-Client: 1' -H 'Content-Type: application/octet-stream' \
      --data-binary "@$f" -o /dev/null || die "file bytes upload"
    api POST /v1/tickets/$tid/attachments "{\"fileId\":\"$fid\"}" >/dev/null
    ok "file uploaded and attached ($sum)"
    api POST /v1/workspaces/$ws/teams "{\"name\":\"가람 팀\",\"members\":[{\"userId\":\"$uid\",\"role\":\"MANAGER\"}]}" >/dev/null
    kid="$(api POST /v1/projects/$pid/tickets '{"title":"한글 점검 티켓","hierarchyKind":"TASK"}' | jget id)"
    doc="$(api POST /v1/workspaces/$ws/docs '{"title":"점검 문서 Smoke","visibility":"WORKSPACE","contentMd":"업그레이드 전에 쓴 본문 smoke body"}' | jget id)"
    channel="$(api POST /v1/workspaces/$ws/channels '{"name":"smoke-점검","visibility":"PUBLIC"}' | jget id)"
    api POST /v1/conversations/$channel/messages '{"bodyMd":"안녕하세요 smoke message"}' >/dev/null
    ok "a Korean team and ticket, a doc, a channel with a message"
    python3 -I -c 'import json,sys;json.dump(dict(zip(["ws","uid","team","project","ticket","file","sha256","korean","doc","channel"],sys.argv[1:])),open(sys.argv[11],"w"))' \
      "$ws" "$uid" "$team" "$pid" "$tid" "$fid" "$sum" "$kid" "$doc" "$channel" "$DIR/smoke-state.json";;
  check)
    [ -f "$DIR/smoke-state.json" ] || die "no smoke-state.json: run seed first"
    st() { python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$DIR/smoke-state.json" "$1"; }
    login; ok "login after restart/upgrade"
    [ "$(api GET /v1/tickets/$(st ticket) | jget title)" = "Smoke ticket" ] || die "ticket lost"
    api GET /v1/projects/$(st project)/tickets | grep -q "Smoke ticket" || die "ticket not listed"
    ok "project and ticket are there"
    att="$(api GET /v1/tickets/$(st ticket)/attachments | jget 0.id)" || die "attachment lost"
    curl -sS -f -b "$JAR" "$URL/v1/attachments/$att/content" -o "$DIR/.smoke-download.bin" || die "file download"
    [ "$(sha256sum "$DIR/.smoke-download.bin" | cut -d' ' -f1)" = "$(st sha256)" ] || die "file bytes differ"
    ok "uploaded file downloads with identical SHA-256"
    [ "$(api GET /v1/tickets/$(st korean) | jget title)" = "한글 점검 티켓" ] || die "Korean ticket lost"
    api GET /v1/docs/$(st doc) | grep -q "업그레이드 전에 쓴 본문 smoke body" || die "doc lost"
    api GET /v1/conversations/$(st channel)/messages | grep -q "안녕하세요 smoke message" || die "message lost"
    ok "Korean ticket, doc and message are there"
    # Indexing follows the write (and a restore rebuilds the index), so wait for it.
    for q in Smoke "$(python3 -I -c 'import urllib.parse;print(urllib.parse.quote("한글 점검"))')"; do
      want="$(st ticket)"; [ "$q" = Smoke ] || want="$(st korean)"
      for i in $(seq 60); do
        api GET "/v1/workspaces/$(st ws)/search?kind=all&q=$q" | grep -q "$want" && break
        [ "$i" -lt 60 ] || die "search does not find the ticket for $q"
        sleep 2
      done
    done
    ok "search finds both tickets";;
  web)
    code="$(curl -sS -o "$DIR/.smoke-index.html" -w '%{http_code}' "$URL/")"; [ "$code" = 200 ] || die "GET / -> $code"
    grep -qi '<div id="root"' "$DIR/.smoke-index.html" || grep -qi '<script' "$DIR/.smoke-index.html" || die "no app shell"
    [ "$(curl -sS -o /dev/null -w '%{http_code}' "$URL/readyz")" = 200 ] || die "/readyz"
    [ "$(curl -sS -o /dev/null -w '%{http_code}' "$URL/v1/me")" = 401 ] || die "/v1/me should answer 401 without a session"
    # A file of the app is kept for a year; a file that is not there must not be (a rollback would look broken in that browser).
    asset="$(grep -o '/assets/[^"]*\.js' "$DIR/.smoke-index.html" | head -n 1)" || die "no script of the app under /assets/"
    curl -fsS -o /dev/null -D "$DIR/.smoke-headers" "$URL$asset" || die "GET $asset"
    grep -qi '^cache-control:.*immutable' "$DIR/.smoke-headers" || die "$asset is served without its long-term cache header"
    code="$(curl -sS -o /dev/null -D "$DIR/.smoke-headers" -w '%{http_code}' "$URL/assets/smoke-no-such-file.js")"; [ "$code" = 404 ] || die "GET a missing asset -> $code"
    ! grep -qi '^cache-control:.*immutable' "$DIR/.smoke-headers" || die "a missing asset is served with the long-term cache header"
    ok "web serves the app, /readyz 200, /v1 reaches core-api (401 without a session), a missing file is not cached";;
  restart)
    # Stop, then start through `up`, which honours depends_on: `compose restart` would also start the one-shot
    # db-setup while PostgreSQL is still shutting down, and it then fails once ("the database system is shutting down").
    dc stop; dc up -d --wait --wait-timeout 300; ok "restarted, healthy again";;
  rehearse)
    rehearse;;
  doctor)
    doctor;;
  backup)
    backups;;
  down)
    if [ "${PURGE:-0}" = 1 ]; then dc down -v; else dc down; fi; ok "down${PURGE:+ (volumes of $P deleted)}";;
  restore)
    restored;;
  gone) # used by `restore`: the ticket of this id is not there
    login
    ! api GET "/v1/tickets/$ID" >/dev/null 2>&1 || die "an erased ticket came back";;
  upgrade)
    upgrade;;
  *) usage;;
esac
