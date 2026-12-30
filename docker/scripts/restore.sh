#!/usr/bin/env bash
# Restore a backup of backup.sh into THIS install directory, on the same or another amd64 host, for real: mail, Push,
# automations and MCP work as they did. Use restore-rehearsal.sh to try a backup without any of that.
#
#   scripts/restore.sh --source-stopped (--erasures FILE | --no-erasures) [--public-url URL] [--keep-sessions] DIR
#
# --source-stopped says that the backed-up installation is stopped and stays stopped: two running copies send every
#                  mail and Push twice and run automations twice. Without it nothing is done.
# --erasures       the newest list of what was erased for good (erasures.jsonl of backup-run.sh); it is erased again
#                  before the service starts, so that nothing deleted comes back.
# --no-erasures    there is no list: the backup's release had none, or nothing was erased since the backup.
# --public-url     the new PENFII_PUBLIC_URL; without it the address in the backup stays.
# --keep-sessions  do not end the sessions. Without it everybody signs in again: a tab left open would go on showing
#                  what the restore removed, and sessions ended since the backup would work again. Keep them only
#                  for a move in which nothing was written after the backup. A backup that pins a release without
#                  `admin-cli end-sessions` keeps them in any case, and the script says so at the end.
#
# Change numbers and revisions always go on from new, random numbers (`admin-cli after-restore`), so that an open tab, an
# unsaved edit or an AI app that still holds one from before the restore reads again instead of overwriting. If that fails
# the service is not started. A backup that pins a release without the command is restored without it, and the script says so.
#
# The install directory must have no .env and its Compose project no container and no volume. The backup's
# source.env becomes .env. Images are this directory's: the release of the backup or a newer one.
# RESTORE_PROJECT (penfii) is the Compose project; RESTORE_COMPOSE_FILES (none) names further Compose files, ":"
# separated. Exit 0: restored and verified. 2: restored from a best-effort backup.
# Anything else: refused, failed or interrupted, and a restore that had begun says that it is incomplete.
set -euo pipefail
# The backup, report and verification steps are the rehearsal's.
# shellcheck source=docker/scripts/restore-rehearsal.sh
source "$(dirname "${BASH_SOURCE[0]}")/restore-rehearsal.sh"

usage() { sed -n '2,26p' "$0"; exit 1; }
stopped=0 url= erasures= no_erasures=0 keep_sessions=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source-stopped) stopped=1; shift;;
    --erasures) [ "$#" -ge 2 ] || usage; erasures="$2"; shift 2;;
    --no-erasures) no_erasures=1; shift;;
    --public-url) [ "$#" -ge 2 ] || usage; url="$2"; shift 2;;
    --keep-sessions) keep_sessions=1; shift;;
    -*) usage;;
    *) break;;
  esac
done
[ "$#" = 1 ] || usage
[ "$stopped" = 1 ] || die "stop the backed-up installation first, then say so with --source-stopped"
if [ -n "$erasures" ]; then
  [ "$no_erasures" = 0 ] || usage
  [ -f "$erasures" ] && [ -r "$erasures" ] || die "no readable erasure list at $erasures"
else
  [ "$no_erasures" = 1 ] || die "say which erasure list to apply (--erasures FILE), or that there is none (--no-erasures)"
fi
[ -z "$url" ] || [[ "$url" =~ ^https?://[^[:space:]\"\'\$#?]+$ ]] || die "--public-url must be an http(s) address"

# The rehearsal functions call the project they work on the rehearsal; here it is the target.
REHEARSAL_PROJECT="${RESTORE_PROJECT:-penfii}"
valid_project "$REHEARSAL_PROJECT" || die "invalid project name"
rh() {
  local -a files=(-f "$INSTALL/compose.yaml") extra=()
  local file
  if [ -n "${RESTORE_COMPOSE_FILES:-}" ]; then
    IFS=: read -r -a extra <<< "$RESTORE_COMPOSE_FILES"
    for file in "${extra[@]}"; do files+=(-f "$file"); done
  fi
  compose -p "$REHEARSAL_PROJECT" "${files[@]}" --env-file "$INSTALL/.env" "$@"
}

dir="$(abs "$1")" || die "no backup directory $1"
check_backup
[ "$legacy" = 0 ] || die "this backup predates restore.sh; see docs/self-hosting.md"
[ ! -e "$INSTALL/.env" ] || die "$INSTALL/.env exists: restore into a new install directory"
filter="label=com.docker.compose.project=$REHEARSAL_PROJECT"
existing="$(docker ps -aq --filter "$filter" && docker volume ls -q --filter "$filter" &&
  docker volume ls -q --filter "name=^${REHEARSAL_PROJECT}_")" || die "could not list the containers and volumes of project $REHEARSAL_PROJECT"
[ -z "$existing" ] || die "project $REHEARSAL_PROJECT already has containers or volumes: restore needs an empty one"

state="$(mktemp -d)"
complete=0
finish() {
  local rc=$?
  rm -rf -- "$state"
  # Whatever stopped it: a failed command of any code, Ctrl-C, a killed container.
  if [ "$complete" = 0 ]; then
    echo "Restore incomplete. To start over: docker compose -p $REHEARSAL_PROJECT down -v, and remove $INSTALL/.env" >&2
    map_failure_status "$rc"
  fi
}
trap finish EXIT
trap 'exit 130' INT TERM HUP

(
  umask 077
  if [ -n "$url" ]; then
    { grep -v '^PENFII_PUBLIC_URL=' "$dir/source.env"; printf 'PENFII_PUBLIC_URL=%s\n' "$url"; } > "$INSTALL/.env"
  else
    cat -- "$dir/source.env" > "$INSTALL/.env"
  fi
)
if grep -qE '^PENFII_(VERSION|IMAGE_PREFIX)=' "$INSTALL/.env"; then
  say "note: .env pins PENFII_VERSION or PENFII_IMAGE_PREFIX, as the backup did; they decide which images run"
fi

say "restoring backup class: $backup_class into project $REHEARSAL_PROJECT"
rh up -d --wait --wait-timeout 90 postgres
[ "$(psql_in rh "SELECT count(*) FROM pg_tables WHERE schemaname = 'penfii'")" = 0 ] || die "the database is not empty"

say "creating the database roles and restoring the dump"
# shellcheck disable=SC2016
rh run --rm --no-deps -T --entrypoint sh db-setup \
  -c 'admin-cli db-provision --owner-role "$PENFII_DB_OWNER_USER" --runtime-role "$PENFII_DB_RUNTIME_USER"'
pg rh pg_restore -U penfii -d penfii --clean --if-exists --exit-on-error < "$dir/penfii.dump"
psql_in rh "ANALYZE" > /dev/null
report rh > "$state/report-restored.txt"
object_references rh > "$state/object-references.txt"

say "restoring the file store"
rh create minio
helper="$(volume_image rh)"
docker run --rm -i --network none --mount "type=volume,src=$(file_volume "$REHEARSAL_PROJECT"),dst=/data" \
  --entrypoint tar "$helper" -xzf - -C /data < "$dir/penfii-files.tar.gz"
rh up -d --wait --wait-timeout 90 minio
# The app account does not exist before minio-setup ran, so the files are read with the root account.
with_s3 rh probe > /dev/null
hash_objects rh "$state/object-references.txt" "$state/object-hashes.txt" root

say "applying migrations, before anybody can reach the service"
rh run --rm --no-deps -T db-setup

commands="$(rh run --rm --no-deps -T admin-cli --help)"
counters_left=0
if grep -qE '^ +after-restore( |$)' <<< "$commands"; then
  say "moving change numbers and revisions on, so that none from before the restore is given again"
  rh run --rm --no-deps -T admin-cli after-restore --apply
else
  counters_left=1
fi

sessions_left=0
if [ "$keep_sessions" = 0 ]; then
  if grep -qE '^ +end-sessions( |$)' <<< "$commands"; then
    say "ending every session: everybody signs in again"
    rh run --rm --no-deps -T admin-cli end-sessions --apply
  else
    sessions_left=1
  fi
fi
left_notes() {
  [ "$counters_left" = 0 ] || cat >&2 <<NOTE
CHANGE NUMBERS AND REVISIONS GO ON FROM THE BACKUP: its release has no 'admin-cli after-restore'. An open tab, an unsaved
edit or a connected AI app from before the restore can miss changes or overwrite what somebody else wrote. Ask everyone
to reload every open Penfii tab and to start their AI apps' work again. After an upgrade to 0.9.0 or later, in $INSTALL:
docker compose -p $REHEARSAL_PROJECT stop core-api
docker compose -p $REHEARSAL_PROJECT run --rm --no-deps admin-cli after-restore --apply
docker compose -p $REHEARSAL_PROJECT up -d
NOTE
  [ "$sessions_left" = 0 ] || cat >&2 <<NOTE
SESSIONS WERE NOT ENDED: the release of this backup has no 'admin-cli end-sessions'. Ask everyone to reload every open
Penfii tab. Sessions ended since the backup work again: have people sign out their other devices under Settings.
After an upgrade to 0.8.0 or later, in $INSTALL: docker compose -p $REHEARSAL_PROJECT run --rm admin-cli end-sessions --apply
NOTE
}

if [ -n "$erasures" ]; then
  say "erasing again what the list names, before anybody can reach the service"
  if ! rh run --rm --no-deps -T admin-cli erasures apply /dev/stdin --apply < "$erasures"; then
    cat >&2 <<HELD
The service was not started. What is named above is still there. To resolve it, in $INSTALL:
1. Keep others out: add PENFII_HTTP_BIND=127.0.0.1 to .env.
2. docker compose -p $REHEARSAL_PROJECT up -d
3. Move out or delete what is named above, in the web app.
4. docker compose -p $REHEARSAL_PROJECT run --rm -T admin-cli erasures apply /dev/stdin --apply < $erasures
   Repeat 3 and 4 until nothing is held.
5. docker compose -p $REHEARSAL_PROJECT run --rm -T admin-cli search-reindex   (this restore did not build the search index)
6. Remove the PENFII_HTTP_BIND line and run docker compose -p $REHEARSAL_PROJECT up -d again.
HELD
    left_notes
    trap - EXIT
    rm -rf -- "$state"
    exit 1
  fi
fi

say "starting $REHEARSAL_PROJECT"
rh up -d --wait --wait-timeout 900

say "verifying"
diff -u "$dir/database-report.txt" "$state/report-restored.txt" || die "the restored database differs from the backup"
cmp -s "$dir/object-references.txt" "$state/object-references.txt" || die "the restored object references differ"
psql_in rh "$migrations_sql" > "$state/migrations-live.txt"
missing="$(grep '^migration ' "$dir/database-report.txt" | grep -Fxv -f "$state/migrations-live.txt" || true)"
[ -z "$missing" ] || die "migrations of the backup are missing: $missing"
verify_object_baseline
with_s3 rh list > /dev/null
verify_search
rh run --rm --no-deps -T admin-cli events-dead
say "restored $REHEARSAL_PROJECT"
left_notes
complete=1
[ "$backup_class" = consistent ] || { echo "BEST-EFFORT backup: point-in-time consistency is unproven" >&2; exit 2; }
