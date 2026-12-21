#!/usr/bin/env bash
# Fast regression checks for the backup and rehearsal scripts. No Docker resources are created.
set -euo pipefail
scripts_dir="$(cd "$(dirname "$0")/../scripts" && pwd)"
source "$scripts_dir/restore-rehearsal.sh"

work="$(mktemp -d)"
trap 'rm -r -- "$work"' EXIT

# The EXIT handler must survive a second signal during recovery, and start both containers first.
(
  dir="$work"
  paused=(minio core-api)
  declare -A running=([minio]=minio [core-api]=core-api)
  docker() { printf '%s %s\n' "$1" "$2" >> "$work/recovery"; }
  wait_healthy() {
    printf 'wait %s\n' "$1" >> "$work/recovery"
    kill -TERM "$BASHPID"
  }
  trap 'backup_exit "$?"' EXIT
  trap 'exit 130' INT TERM HUP
  kill -TERM "$BASHPID"
) 2>"$work/interrupt" &
pid=$!
rc=0
wait "$pid" || rc=$?
[ "$rc" = 130 ]
printf 'start minio\nstart core-api\nwait minio\nwait core-api\n' | diff - "$work/recovery"
echo "ok: consecutive signals cannot interrupt source recovery"

for args in missing empty; do
  dir_arg=()
  if [ "$args" = empty ]; then dir_arg=(''); fi
  rc=0
  SOURCE_ENV="$work/missing.env" "$scripts_dir/backup.sh" --online "${dir_arg[@]}" >"$work/usage" 2>&1 || rc=$?
  [ "$rc" = 1 ]
  grep -q 'usage: backup' "$work/usage"
done
echo "ok: backup requires an explicit destination"

# The source is read with every Compose file it runs with: from compose.yaml alone, Compose 2 sees a network created
# with an override (the smoke's pinned data range) as changed, and `run` stops the source and recreates the network.
(
  compose() { printf '%s\n' "$@" > "$work/src-args"; }
  INSTALL=/install SOURCE_PROJECT=source SOURCE_ENV=/install/.env
  SOURCE_COMPOSE_FILES=/install/networks.yaml:/other/extra.yaml
  src ps -q
  printf '%s\n' -p source -f /install/compose.yaml -f /install/networks.yaml -f /other/extra.yaml \
    --env-file /install/.env ps -q | diff - "$work/src-args"
  SOURCE_COMPOSE_FILES=
  src ps -q
  printf '%s\n' -p source -f /install/compose.yaml --env-file /install/.env ps -q | diff - "$work/src-args"
)
echo "ok: the source is read with the Compose files it runs with"

(
  docker() {
    case "$2" in
      ls) echo test-network-id;;
      inspect) printf 'ipv6 fd00::/64\nexisting 172.29.250.0/25\n';;
    esac
  }
  REHEARSAL_SUBNET=172.29.250.128/25
  check_rehearsal_subnet
  REHEARSAL_SUBNET=172.29.250.64/26
  if (check_rehearsal_subnet) >"$work/overlap" 2>&1; then
    echo "error: restore accepted an overlapping subnet" >&2
    exit 1
  fi
  grep -q 'REHEARSAL_SUBNET 172.29.250.64/26 overlaps Docker network existing (172.29.250.0/25)' "$work/overlap"
)
echo "ok: neighboring subnets accepted and overlap refused"

# The optional data and edge ranges are checked too: valid, apart from each other, and apart from every Docker network.
(
  docker() {
    case "$2" in
      ls) echo test-network-id;;
      inspect) printf 'existing 172.29.250.0/25\n';;
    esac
  }
  REHEARSAL_SUBNET=172.29.250.128/26
  REHEARSAL_DATA_SUBNET=172.29.250.192/26
  check_rehearsal_subnet
  for bad in 172.29.250.64/26:'overlaps Docker network existing' 172.29.250.128/25:'overlaps REHEARSAL_DATA_SUBNET' not-a-range:'REHEARSAL_DATA_SUBNET must be an IPv4 range'; do
    REHEARSAL_DATA_SUBNET="${bad%%:*}"
    if (check_rehearsal_subnet) >"$work/data-subnet" 2>&1; then
      echo "error: restore accepted data subnet ${bad%%:*}" >&2
      exit 1
    fi
    grep -q "${bad#*:}" "$work/data-subnet"
  done
  REHEARSAL_DATA_SUBNET=172.29.250.192/26
  REHEARSAL_EDGE_SUBNET=172.29.251.0/24
  check_rehearsal_subnet
  for bad in 172.29.250.192/27:'REHEARSAL_DATA_SUBNET 172.29.250.192/26 overlaps REHEARSAL_EDGE_SUBNET' 172.29.250.0/26:'overlaps Docker network existing'; do
    REHEARSAL_EDGE_SUBNET="${bad%%:*}"
    if (check_rehearsal_subnet) >"$work/edge-subnet" 2>&1; then
      echo "error: restore accepted edge subnet ${bad%%:*}" >&2
      exit 1
    fi
    grep -q "${bad#*:}" "$work/edge-subnet"
  done
  REHEARSAL_DATA_SUBNET= REHEARSAL_EDGE_SUBNET=
  check_rehearsal_subnet
)
echo "ok: the optional data and edge subnets are validated like the frontend one"

# The missing compose file fails preparation after creating the private rehearsal directory.
(
  docker() { :; }
  timeout() { return 1; }
  INSTALL="$work/missing"
  REHEARSAL_PORT=18080
  REHEARSAL_SUBNET=172.29.250.0/24
  state="$work/rehearsal"
  prepare_rehearsal
) >"$work/prepare" 2>&1 &
pid=$!
if wait "$pid"; then
  echo "error: restore preparation succeeded without a compose file" >&2
  exit 1
fi
grep -q 'compose.yaml' "$work/prepare"
[ ! -e "$work/rehearsal" ]
echo "ok: failed preparation removes its state directory"

(
  dir="$work/restore"
  backup_class=consistent
  check_project() { :; }
  prepare_rehearsal() { :; }
  rh() { return 2; }
  cmd_restore
) >"$work/restore.log" 2>&1 &
rc=0
wait "$!" || rc=$?
[ "$rc" = 1 ]
grep -q 'Rehearsal incomplete' "$work/restore.log"
echo "ok: restore maps unexpected status 2 to failure"

(
  psql_in() {
    echo poll >> "$work/writer-polls"
    local poll
    poll="$(wc -l < "$work/writer-polls")"
    if [ "$poll" -le "$busy_polls" ]; then
      echo "penfii_app (PID $poll)"
    fi
  }
  sleep() { echo "$1" >> "$work/writer-sleeps"; }

  writer_case() {
    local busy_polls="$1" want_status="$2" want_polls="$3" rc=0
    : > "$work/writer-polls"
    : > "$work/writer-sleeps"
    assert_no_database_writers 3 0.5 >"$work/writer.log" 2>&1 &
    wait "$!" || rc=$?
    [ "$rc" = "$want_status" ]
    [ "$(wc -l < "$work/writer-polls")" = "$want_polls" ]
    [ "$(wc -l < "$work/writer-sleeps")" = "$((want_polls - 1))" ]
    ! grep -qvxF '0.5' "$work/writer-sleeps"
    if [ "$want_status" = 0 ]; then [ ! -s "$work/writer.log" ]; fi
  }
  writer_case 0 0 1
  writer_case 2 0 3
  writer_case 9 1 4
  grep -Fqx 'error: write pause requires all other Penfii database writers to disconnect: penfii_app (PID 4)' "$work/writer.log"
)
echo "ok: writer check returns immediately, rechecks draining sessions and refuses after the limit"

(
  dir="$work/class"
  mkdir "$dir"
  cd "$dir"
  printf 'source_project backup-test\nbackup_mode online\nbackup_class best-effort\n' > manifest.txt
  sha256sum manifest.txt > BEST-EFFORT.sha256
  check_backup
  [ "$backup_class" = best-effort ]
  mv BEST-EFFORT.sha256 SHA256SUMS
  if (check_backup) >"$work/wrong-marker" 2>&1; then
    echo "error: best-effort backup accepted with a consistent completion marker" >&2
    exit 1
  fi
  grep -q 'backup class does not match its completion marker' "$work/wrong-marker"
)
echo "ok: best-effort needs its own completion marker"

(
  SOURCE_ENV="$work/source.env"
  : > "$SOURCE_ENV"
  src() { printf '%s-container\n' "${!#}"; }
  record_images() { :; }
  file_volume() { echo fixture-volume; }
  volume_image() { echo fixture-image; }
  assert_no_database_writers() { :; }
  wait_healthy() { :; }
  hash_objects() { : > "$3"; }
  capture_database() {
    [ "$capture_rc" = 0 ] || return "$capture_rc"
    touch "$dir/penfii.dump" "$dir/database-report.txt" "$dir/object-references.txt"
  }
  docker() {
    case "$1" in
      run) printf 'fixture archive\n'; return "$tar_rc";;
      inspect) echo false;;
      stop|start) :;;
      *) return 99;;
    esac
  }
  backup_case() {
    local mode="$1" tar_rc="$2" capture_rc="$3" want="$4" rc=0
    local destination="$work/$mode-$tar_rc-$capture_rc"
    cmd_backup "--$mode" "$destination" > "$destination.log" 2>&1 &
    wait "$!" || rc=$?
    [ "$rc" = "$want" ] || { cat "$destination.log" >&2; die "expected exit $want, received $rc"; }
    if [ "$want" = 2 ]; then
      [ -s "$destination/BEST-EFFORT.sha256" ]
      grep -qx 'backup_class best-effort' "$destination/manifest.txt"
      grep -qx 'archive_changed_while_reading yes' "$destination/manifest.txt"
    else
      [ ! -e "$destination/BEST-EFFORT.sha256" ] && [ ! -e "$destination/SHA256SUMS" ]
    fi
  }
  backup_case online 1 0 2
  backup_case pause 1 0 1
  backup_case online 2 0 1
  backup_case online 3 0 1
  backup_case online 0 2 1
)
echo "ok: only online tar status 1 completes best-effort and unexpected status 2 is a failure"

(
  with_s3() { cat >/dev/null; }
  : > "$work/references"
  hash_objects src "$work/references" "$work/hashes"
  printf 'workspaces/one/files/two/uploads/three 4\n' > "$work/references"
  if (hash_objects src "$work/references" "$work/hashes") >"$work/missing-hash" 2>&1; then
    echo "error: missing object hash accepted" >&2
    exit 1
  fi
  grep -q 'hashed object keys differ from the snapshot references' "$work/missing-hash"
)
echo "ok: an empty snapshot is accepted and missing hashes are refused"

(
  dir="$work/baseline"
  state="$dir/rehearsal"
  backup_class=consistent
  mkdir -p "$state"
  printf 'workspaces/object %s\n' "$(printf good | sha256sum | cut -d ' ' -f1)" > "$dir/object-hashes.txt"
  cp "$dir/object-hashes.txt" "$state/object-hashes.txt"
  verify_object_baseline >/dev/null
  printf 'workspaces/object %s\n' "$(printf evil | sha256sum | cut -d ' ' -f1)" > "$state/object-hashes.txt"
  if (verify_object_baseline) >"$work/mismatch" 2>&1; then
    echo "error: accepted a different restored digest" >&2
    exit 1
  fi
  grep -q 'restored object SHA-256 hashes differ' "$work/mismatch"
  rm "$state/object-hashes.txt"
  if (verify_object_baseline) >"$work/unreadable" 2>&1; then
    echo "error: accepted an unreadable restored object set" >&2
    exit 1
  fi
  grep -q 'could not read all referenced objects before core-api started' "$work/unreadable"
)
echo "ok: verification rejects changed hashes and missing pre-start object measurements"

# A dump carries no planner statistics: the restore analyzes the database right after loading it and before the baseline
# report is taken, so a Ticket read on a large restored copy cannot run into the statement timeout (PFI-111).
awk '/pg_restore -U penfii/ { r = NR } /psql_in rh "ANALYZE"/ { a = NR } /report rh > "\$state\/report-restored.txt"/ { b = NR }
     END { exit !(r && a > r && b > a) }' "$scripts_dir/restore-rehearsal.sh"
echo "ok: the restore analyzes the database after the load and before the baseline"

# When the source stack changed during the rehearsal, smoke.sh prints which container changed and the state, log lines and
# events behind it: the job's containers are gone by the time anyone looks (PFI-163). A fake docker answers from fixtures.
(
  # shellcheck source=docker/release/smoke-diagnose.sh
  source "$(dirname "$0")/smoke-diagnose.sh"
  P=penfii-smoke
  die() { echo "FAIL: $*" >&2; exit 1; }
  dc() { echo core-api-id minio-id; }
  docker() {
    case "$1" in
      inspect)
        if [ "$2" = --format ]; then
          case "$3" in
            *RestartCount*) echo '  state: status=running running=true restarting=false exit_code=0 oom_killed=true'
              echo '  restart_count=1 restart_policy=unless-stopped error=""';;
            *'Health.Log'*) echo '  health probe 04:16:00 exit=0 "ok"';;
            *com.docker.compose.service*) printf 'core-api core-api-id %s %s\nminio minio-id %s %s\n' "$STARTED_CORE" "$MOUNTS_CORE" "$STARTED_MINIO" "$MOUNTS_MINIO";;
          esac
        fi;;
      logs) echo 'core-api: shutting down';;
      events) printf '1797400000 die core-api exit=137 signal=\n1797400001 start core-api exit= signal=\n1797400002 exec_start minio exit= signal=\n';;
      info) echo 'memory=7000000000 cpus=2 docker=29.0.0';;
    esac
  }
  bind='{"Destination":"/setup.sh","Mode":"ro","RW":false,"Source":"/install/minio/setup.sh","Type":"bind"}'
  volume='{"Destination":"/data","Driver":"local","Name":"v1","RW":true,"Source":"/var/lib/docker/volumes/v1/_data","Type":"volume"}'
  MOUNTS_CORE='[]' MOUNTS_MINIO="[$volume,$bind]"
  STARTED_CORE=t1 STARTED_MINIO=t1; before="$(source_services)"
  [ "$(source_services)" = "$before" ]
  # Docker lists the mounts of a container in no fixed order: the same set the other way round is no change (PFI-163).
  MOUNTS_MINIO="[$bind,$volume]"
  [ "$(source_services)" = "$before" ] || { echo "error: the same mounts in another order counted as a change" >&2; exit 1; }
  MOUNTS_MINIO="[$bind,${volume//v1/v2}]"
  [ "$(source_services)" != "$before" ] || { echo "error: a different mount was not seen" >&2; exit 1; }
  MOUNTS_MINIO="[$volume,$bind]"
  STARTED_CORE=t2; after="$(source_services)"
  [ "$after" != "$before" ]
  explain_source_change "$before" "$after" 1797400000 2>"$work/explain"
  grep -q '^== core-api (core-api-id)' "$work/explain"
  if grep -q '^== minio (minio-id)' "$work/explain"; then echo "error: reported a container that did not change" >&2; exit 1; fi
  grep -q 'oom_killed=true' "$work/explain"
  grep -q 'restart_count=1' "$work/explain"
  grep -q 'core-api: shutting down' "$work/explain"
  grep -q 'die core-api exit=137' "$work/explain"
  if grep -q 'exec_start' "$work/explain"; then echo "error: printed an exec event" >&2; exit 1; fi
  grep -q 'memory=7000000000' "$work/explain"
)
echo "ok: a changed source container is named with its state, log and events, and mounts are compared as a set"
