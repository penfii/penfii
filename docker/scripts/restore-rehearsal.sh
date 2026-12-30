#!/usr/bin/env bash
# Back up the Compose install and rehearse recovery in a separate project.
#
#   scripts/backup.sh [--online|--pause] DIR
#   scripts/restore-rehearsal.sh restore DIR
#   scripts/restore-rehearsal.sh verify  DIR
#   scripts/restore-rehearsal.sh down    DIR
#
# The legacy "restore-rehearsal.sh backup" command accepts the same options.
# Put backups outside the install and any source checkout. The parent must exist.
# SOURCE_PROJECT (penfii) and SOURCE_ENV (<install>/.env) select the source. SOURCE_COMPOSE_FILES (default: none)
# names the Compose files the source runs with besides compose.yaml, separated by ":", in the order of its -f options.
# Without them Compose 2 sees a network the source created with another setting as changed, and its `run` stops the
# source's containers and recreates that network.
# REHEARSAL_PROJECT (penfii-rehearsal), REHEARSAL_PORT (18080) and
# REHEARSAL_SUBNET (172.29.250.0/24) select the isolated project on restore. REHEARSAL_DATA_SUBNET and
# REHEARSAL_EDGE_SUBNET (default: none, Docker picks a whole /16 of its pools for each) pin the rehearsal's `data` and
# `rehearsal-edge` networks to small ranges, for a host whose Docker address pools are nearly used up. No range may
# overlap another or any Docker network.
set -euo pipefail
umask 077

INSTALL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SOURCE_PROJECT="${SOURCE_PROJECT:-penfii}"
SOURCE_ENV="${SOURCE_ENV:-$INSTALL/.env}"
REHEARSAL_PROJECT="${REHEARSAL_PROJECT:-penfii-rehearsal}"
REHEARSAL_PORT="${REHEARSAL_PORT:-18080}"
REHEARSAL_SUBNET="${REHEARSAL_SUBNET:-172.29.250.0/24}"
REHEARSAL_DATA_SUBNET="${REHEARSAL_DATA_SUBNET:-}"
REHEARSAL_EDGE_SUBNET="${REHEARSAL_EDGE_SUBNET:-}"
MARKER_LABEL=org.penfii.restore-rehearsal

die() { echo "error: $*" >&2; exit 1; }
say() { echo "== $*"; }
valid_project() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; }
# Status 2 is reserved for an explicitly completed best-effort operation.
map_failure_status() { if [ "$1" = 2 ]; then exit 1; fi; }

# Explicit files and project names bypass local overrides. Compose otherwise gives exported settings
# precedence over the saved env file, even when a setting (such as SMTP) must be disabled on the copy.
compose() (
  local key
  for key in $(compgen -e); do
    case "$key" in PENFII_*|POSTGRES_PASSWORD|COMPOSE_*) unset "$key";; esac
  done
  # Compose writes each container it creates to stderr, and cron mails that after every good run. Errors still show.
  [ -t 2 ] || export COMPOSE_PROGRESS=quiet
  docker compose "$@"
)
src() {
  local -a files=(-f "$INSTALL/compose.yaml") extra=()
  local file
  if [ -n "${SOURCE_COMPOSE_FILES:-}" ]; then
    IFS=: read -r -a extra <<< "$SOURCE_COMPOSE_FILES"
    for file in "${extra[@]}"; do files+=(-f "$file"); done
  fi
  compose -p "$SOURCE_PROJECT" "${files[@]}" --env-file "$SOURCE_ENV" "$@"
}
rh() {
  compose -p "$REHEARSAL_PROJECT" -f "$state/compose.yaml" -f "$state/isolation.yaml" \
    --env-file "$dir/source.env" --env-file "$state/rehearsal.env" "$@"
}
marker_volume() { echo "${REHEARSAL_PROJECT}_rehearsal-marker"; }
abs() { (cd "$1" 2>/dev/null && pwd -P); }

pg() { "$1" exec -T postgres "${@:2}"; }
psql_in() { pg "$1" psql -X -U penfii -d penfii -v ON_ERROR_STOP=1 -qAt -c "$2"; }
snapshot_query() {
  local begin="BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"
  if [ -n "${3:-}" ]; then begin+=" SET TRANSACTION SNAPSHOT '$3';"; fi
  psql_in "$1" "$begin $2 COMMIT;"
}
migrations_sql="SELECT 'migration ' || version || ' ' || success || ' ' || encode(checksum, 'hex')
  FROM penfii._sqlx_migrations ORDER BY version;"
report() {
  snapshot_query "$1" "
    $migrations_sql
    SELECT 'rows ' || table_name || ' ' ||
           (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
      FROM information_schema.tables WHERE table_schema = 'penfii' AND table_type = 'BASE TABLE'
      ORDER BY table_name;" "${2:-}"
}

object_references() {
  snapshot_query "$1" "
    SELECT key || ' ' || bytes FROM (
      SELECT storage_key AS key, byte_size::text AS bytes FROM penfii.files
        WHERE deleted_at IS NULL AND state <> 'UPLOADING'
      UNION ALL
      SELECT avatar_object_key, '-' FROM penfii.users WHERE avatar_object_key IS NOT NULL
    ) refs ORDER BY key COLLATE \"C\";" "${2:-}"
}

capture_database() (
  # Keep the exporter alive until pg_dump and both inventory queries have imported its snapshot.
  coproc EXPORTER { pg src psql -X -U penfii -d penfii -v ON_ERROR_STOP=1 -qAt; }
  local snapshot exporter_pid="$EXPORTER_PID"
  printf '%s\n' 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' 'SELECT pg_export_snapshot();' >&"${EXPORTER[1]}"
  read -r -u "${EXPORTER[0]}" snapshot || die "could not export a PostgreSQL snapshot"
  [[ "$snapshot" =~ ^[0-9A-Fa-f-]+$ ]] || die "invalid PostgreSQL snapshot identifier"
  pg src pg_dump -U penfii -Fc --snapshot="$snapshot" penfii > "$dir/penfii.dump"
  [ -s "$dir/penfii.dump" ] || die "empty dump"
  report src "$snapshot" > "$dir/database-report.txt"
  object_references src "$snapshot" > "$dir/object-references.txt"
  printf '\\q\n' >&"${EXPORTER[1]}"
  wait "$exporter_pid"
)

# Read the same account core-api uses, with its credentials in the job's private tmpfs.
# The list travels on stdin, so neither the container's uid nor bind mount permissions affect it.
with_s3() { # compose function, action (hash reads its keys from stdin)
  # shellcheck disable=SC2016
  "$1" run --rm --no-deps -T --entrypoint bash minio-setup -ec '
    set -o pipefail
    umask 077
    escape() { local v=$1; v=${v//\\/\\\\}; printf "%s" "${v//\"/\\\"}"; }
    export MC_CONFIG_DIR=/tmp/penfii-backup-mc
    mkdir "$MC_CONFIG_DIR"
    # Rehearsal hashes are taken before setup can recreate a missing app account.
    if [ "$2" = root ]; then APP_USER= APP_PASSWORD=; fi
    printf "{\"version\":\"10\",\"aliases\":{\"store\":{\"url\":\"http://minio:9000\",\"accessKey\":\"%s\",\"secretKey\":\"%s\",\"api\":\"s3v4\",\"path\":\"auto\"}}}\n" \
      "$(escape "${APP_USER:-$ROOT_USER}")" "$(escape "${APP_PASSWORD:-$ROOT_PASSWORD}")" > "$MC_CONFIG_DIR/config.json"
    case "$1" in
      probe)
        if [ -z "$APP_USER" ]; then echo not-configured
        elif mc ls "store/$BUCKET" </dev/null >/dev/null; then echo works
        else echo missing; fi;;
      list) mc ls "store/$BUCKET" </dev/null;;
      hash)
        while IFS=" " read -r key expected; do
          [[ "$key" =~ ^[a-zA-Z0-9/_-]+$ && "$expected" =~ ^([0-9]+|-)$ ]] || exit 1
          IFS=/ read -r _ owner kind id _ <<< "$key"
          object="object $key"
          case "$kind" in
            files) object+=" (file ID $id)";;
            avatars) object+=" (avatar for user ID $owner)";;
          esac
          exec {counter_fd}> >(wc -c > "$MC_CONFIG_DIR/size")
          counter=$!
          if ! digest="$(mc cat "store/$BUCKET/$key" </dev/null | tee "/dev/fd/$counter_fd" | sha256sum)"; then
            echo "could not read $object" >&2
            exit 1
          fi
          exec {counter_fd}>&-
          wait "$counter"
          read -r bytes < "$MC_CONFIG_DIR/size"
          if [ "$expected" != - ] && [ "$bytes" != "$expected" ]; then
            echo "size mismatch for $object: expected $expected bytes, read $bytes" >&2
            exit 1
          fi
          printf "%s %s\n" "$key" "${digest%% *}"
        done;;
      *) exit 2;;
    esac
  ' bash "$2" "${3:-app}"
}

hash_objects() { # compose function, snapshot references, output hashes
  with_s3 "$1" hash "${4:-app}" < "$2" > "$3" || die "could not read all referenced objects through S3"
  cut -d ' ' -f1 "$2" | cmp -s - <(cut -d ' ' -f1 "$3") || die "hashed object keys differ from the snapshot references"
}

verify_object_baseline() {
  [ -f "$state/object-hashes.txt" ] || die "could not read all referenced objects before core-api started"
  echo "$(wc -l < "$state/object-hashes.txt") referenced objects readable before core-api started"
  if [ "$backup_class" = consistent ]; then
    cmp -s "$dir/object-hashes.txt" "$state/object-hashes.txt" || die "restored object SHA-256 hashes differ from the backup"
    echo "all referenced object SHA-256 hashes matched"
  fi
}

volume_image() { # postgres has GNU tar, find and a shell in both installs
  docker inspect --format '{{.Image}}' "$("$1" ps -q postgres)"
}

file_volume() { # project name
  local volume="${1}_penfii-files"
  [ "$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}' "$volume")" = "$1 penfii-files" ] \
    || die "no Compose file store volume for $1"
  printf '%s\n' "$volume"
}

record_images() {
  local svc
  for svc in postgres minio opensearch core-api web; do
    printf 'image %s ' "$svc"
    docker inspect -f '{{.Config.Image}} {{.Image}}' "$("$1" ps -a -q "$svc")"
  done
}

wait_healthy() {
  local until=$((SECONDS + 120))
  while [ "$SECONDS" -lt "$until" ]; do
    if [ "$(docker inspect -f '{{.State.Health.Status}}' "$1")" = healthy ]; then return 0; fi
    sleep 1
  done
  return 1
}

restart_source() {
  local svc id failed=0
  local -a started=()
  for svc in "${paused[@]}"; do
    id="${running[$svc]}"
    # Compose start can also run the one-shot setup jobs. Resume only what the pause stopped.
    if docker start "$id" >/dev/null; then
      started+=("$svc")
    else
      echo "error: could not start $svc in $SOURCE_PROJECT" >&2
      failed=1
    fi
  done
  for svc in "${started[@]}"; do
    if ! wait_healthy "${running[$svc]}"; then
      echo "error: $svc did not become healthy in $SOURCE_PROJECT" >&2
      failed=1
    fi
  done
  return "$failed"
}

backup_exit() {
  trap '' INT TERM HUP
  if [ "${#paused[@]}" -gt 0 ]; then
    restart_source || echo "error: check the source services in $SOURCE_PROJECT" >&2
  fi
  if [ ! -s "$dir/SHA256SUMS" ] && [ ! -s "$dir/BEST-EFFORT.sha256" ]; then
    echo "Backup incomplete: $dir" >&2
  fi
  map_failure_status "$1"
}

assert_stopped() {
  local ids status
  ids="$(src ps -a -q "$1")"
  [ "$ids" = "${running[$1]}" ] || die "$1 containers changed during the write pause"
  status="$(docker inspect -f '{{.State.Running}}' "$ids")"
  [ "$status" = false ] || die "$1 is running during the write pause"
}

assert_no_database_writers() {
  local retries="${1:-35}" interval="${2:-1}" sessions
  # Active statements can outlive a stopped client. Allow for the runtime role's 30s timeout.
  while :; do
    # Check privileges so custom Compose role names and the schema owner are covered.
    sessions="$(psql_in src "
      SELECT usename || ' (PID ' || pid || ')' FROM pg_stat_activity
      WHERE datname = current_database() AND backend_type = 'client backend'
        AND pid <> pg_backend_pid()
        AND has_table_privilege(usesysid, 'penfii.files', 'INSERT,UPDATE,DELETE,TRUNCATE')
      ORDER BY pid;")" || return "$?"
    [ -n "$sessions" ] || return 0
    [ "$retries" -gt 0 ] || die "write pause requires all other Penfii database writers to disconnect: $sessions"
    sleep "$interval"
    retries=$((retries - 1))
  done
}

archive_file_store() {
  local rc=0
  local -a warnings=()
  if [ "$mode" = online ]; then warnings=(--warning=no-file-changed --warning=no-file-removed); fi
  docker run --rm --network none --mount "type=volume,src=$volume,dst=/data,readonly" \
    --entrypoint tar "$helper" "${warnings[@]}" -czf - -C /data . > "$dir/penfii-files.tar.gz" || rc=$?
  case "$mode:$rc" in
    *:0) ;;
    online:1) echo "archive_changed_while_reading yes" >> "$dir/manifest.txt";;
    *) die "file store archive failed (tar or Docker exit status $rc)";;
  esac
  [ -s "$dir/penfii-files.tar.gz" ] || die "empty file store archive"
}

cmd_backup() (
  trap 'map_failure_status "$?"' EXIT
  local mode=pause class=consistent marker=SHA256SUMS
  while [ "$#" -gt 1 ]; do
    case "$1" in
      --online) mode=online;;
      --pause) mode=pause;;
      *) die "unknown backup option $1";;
    esac
    shift
  done
  [[ "$#" = 1 && -n "$1" && "$1" != -* ]] || die "usage: backup [--online|--pause] DIR"
  if [ "$mode" = online ]; then
    class=best-effort
    marker=BEST-EFFORT.sha256
  fi
  valid_project "$SOURCE_PROJECT" || die "invalid SOURCE_PROJECT"
  [ -f "$SOURCE_ENV" ] || die "no $SOURCE_ENV"
  exec 8<"$SOURCE_ENV"
  flock -n 8 || die "another backup is using $SOURCE_ENV"
  local dir parent volume helper install_root
  local -a paused=()
  local -A running=()
  parent="$(abs "$(dirname "$1")")" || die "the backup's parent directory must exist"
  dir="$parent/$(basename "$1")"
  install_root="$INSTALL"
  [ ! -e "$INSTALL/../.git" ] || install_root="$(abs "$INSTALL/..")"
  case "$dir/" in "$install_root"/*) die "put backups outside $install_root";; esac

  local svc core_containers
  core_containers="$(src ps -a -q core-api)"
  [[ "$core_containers" != *$'\n'* ]] || die "more than one core-api container exists in $SOURCE_PROJECT"
  for svc in postgres core-api minio web opensearch; do
    running[$svc]="$(src ps -q "$svc")"
    [ -n "${running[$svc]}" ] || die "$svc is not running in $SOURCE_PROJECT"
  done
  volume="$(file_volume "$SOURCE_PROJECT")"
  helper="$(volume_image src)"
  mkdir -m 700 -- "$dir" || die "cannot create a new backup directory $dir"
  trap 'backup_exit "$?"' EXIT
  trap 'exit 130' INT TERM HUP

  cat -- "$SOURCE_ENV" > "$dir/source.env"
  {
    echo "created $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "source_project $SOURCE_PROJECT"
    echo "backup_mode $mode"
    record_images src
  } > "$dir/manifest.txt"

  if [ "$mode" = pause ]; then
    say "pausing core-api writes"
    paused=(core-api)
    docker stop "${running[core-api]}" >/dev/null
    assert_stopped core-api
    assert_no_database_writers
  fi
  say "dumping PostgreSQL and inventorying objects from one snapshot"
  capture_database
  if [ "$mode" = pause ]; then
    assert_stopped core-api
    say "hashing every object referenced by the PostgreSQL snapshot"
    hash_objects src "$dir/object-references.txt" "$dir/object-hashes.txt"
    paused=(minio core-api)
    docker stop "${running[minio]}" >/dev/null
  fi

  say "archiving the file store from a read-only mount"
  if [ "$mode" = pause ]; then
    assert_stopped core-api
    assert_stopped minio
  fi
  archive_file_store

  if [ "${#paused[@]}" -gt 0 ]; then
    say "starting the source again"
    restart_source
    paused=()
  fi
  echo "backup_class $class" >> "$dir/manifest.txt"
  (
    cd "$dir"
    files=(penfii.dump penfii-files.tar.gz source.env manifest.txt database-report.txt object-references.txt)
    if [ "$class" = consistent ]; then files+=(object-hashes.txt); fi
    sha256sum "${files[@]}" > .checksums
    mv .checksums "$marker"
  )
  say "backup complete ($class): $dir"
  trap - EXIT
  if [ "$class" = best-effort ]; then exit 2; fi
)

backup_field() { awk -v key="$1" '$1 == key {print $2}' "$dir/manifest.txt"; }

backup_image() {
  local ref
  ref="$(awk -v svc="$1" '$1 == "image" && $2 == svc {print $3}' "$dir/manifest.txt")"
  [[ "$ref" =~ ^[a-zA-Z0-9._/:@-]+$ ]] || die "missing or invalid image reference for $1"
  printf '%s\n' "$ref"
}

lock_backup() {
  dir="$(abs "$1")" || die "no backup directory $1"
  state="$dir/rehearsal"
  [ -O "$dir" ] && [ "$(stat -c %a "$dir")" = 700 ] || die "the backup directory must be caller-owned, mode 700"
  # Hold this until exit so restore, verify and down of the same backup cannot overlap.
  exec 9<"$dir"
  flock -n 9 || die "another rehearsal command is using $dir"
}

check_backup() {
  local marker
  if [ -s "$dir/SHA256SUMS" ] && [ ! -e "$dir/BEST-EFFORT.sha256" ]; then
    marker=SHA256SUMS
  elif [ -s "$dir/BEST-EFFORT.sha256" ] && [ ! -e "$dir/SHA256SUMS" ]; then
    marker=BEST-EFFORT.sha256
  else
    die "backup is incomplete or has conflicting completion markers"
  fi
  (cd "$dir" && sha256sum --strict --status -c "$marker") || die "backup checksum mismatch"
  backup_class="$(backup_field backup_class)"
  case "$marker:$backup_class" in
    SHA256SUMS:consistent|BEST-EFFORT.sha256:best-effort) ;;
    SHA256SUMS:) backup_class=best-effort;; # older backups have no consistency proof
    *) die "backup class does not match its completion marker";;
  esac
  SOURCE_PROJECT="$(backup_field source_project)"
  valid_project "$SOURCE_PROJECT" || die "invalid source project in the manifest"
  legacy=0
  if [ -z "$(backup_field backup_mode)" ]; then
    # The earlier source-checkout tool kept row counts and the object count in its manifest.
    [[ "$(backup_field files_objects)" =~ ^[0-9]+$ ]] || die "unrecognized backup manifest"
    legacy=1
  fi
}

check_project() {
  valid_project "$REHEARSAL_PROJECT" || die "invalid rehearsal project"
  [ "$SOURCE_PROJECT" != "$REHEARSAL_PROJECT" ] || die "source and rehearsal projects must differ"
}

check_marker() {
  local token
  check_project
  token="$(cat "$state/token")"
  [ -n "$token" ] && \
    [ "$(docker volume inspect -f "{{index .Labels \"$MARKER_LABEL\"}}" "$(marker_volume)")" = "$token" ] \
    || die "project $REHEARSAL_PROJECT does not belong to this rehearsal"
}

load_rehearsal() {
  [ -f "$state/project" ] || die "run restore first"
  REHEARSAL_PROJECT="$(cat "$state/project")"
  REHEARSAL_PORT="$(cat "$state/port")"
  SOURCE_PROJECT="$(cat "$state/source-project")"
  check_marker
}

ipv4_range() {
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$ ]] || return 1
  local octet address=0 prefix=$((10#${BASH_REMATCH[5]})) size first
  [ "$prefix" -le 32 ] || return 1
  for octet in "${BASH_REMATCH[@]:1:4}"; do
    [ "$((10#$octet))" -le 255 ] || return 1
    address=$((address * 256 + 10#$octet))
  done
  size=$((1 << (32 - prefix)))
  first=$((address / size * size))
  printf '%s %s\n' "$first" "$((first + size - 1))"
}

# The rehearsal's own ranges (REHEARSAL_SUBNET, and REHEARSAL_DATA_SUBNET and REHEARSAL_EDGE_SUBNET when set) must not
# overlap each other or the range of any Docker network that exists.
check_rehearsal_subnet() {
  local var range first last networks subnets name subnet other_first other_last i j
  local -a ids names=(REHEARSAL_SUBNET) firsts=() lasts=()
  [ -z "$REHEARSAL_DATA_SUBNET" ] || names+=(REHEARSAL_DATA_SUBNET)
  [ -z "$REHEARSAL_EDGE_SUBNET" ] || names+=(REHEARSAL_EDGE_SUBNET)
  for var in "${names[@]}"; do
    range="$(ipv4_range "${!var}")" || die "$var must be an IPv4 range such as 172.29.250.0/24"
    read -r first last <<< "$range"
    firsts+=("$first"); lasts+=("$last")
  done
  for i in "${!names[@]}"; do
    for ((j = i + 1; j < ${#names[@]}; j++)); do
      if (( firsts[i] <= lasts[j] && firsts[j] <= lasts[i] )); then
        die "${names[i]} ${!names[i]} overlaps ${names[j]} ${!names[j]}"
      fi
    done
  done
  networks="$(docker network ls -q)"
  [ -n "$networks" ] || return 0
  mapfile -t ids <<< "$networks"
  subnets="$(docker network inspect --format '{{ $name := .Name }}{{ range .IPAM.Config }}{{ if .Subnet }}{{ println $name .Subnet }}{{ end }}{{ end }}' "${ids[@]}")"
  while read -r name subnet; do
    [[ -n "$subnet" && "$subnet" != *:* ]] || continue
    range="$(ipv4_range "$subnet")" || die "could not read the IPv4 range of Docker network $name"
    read -r other_first other_last <<< "$range"
    for i in "${!names[@]}"; do
      if (( firsts[i] <= other_last && other_first <= lasts[i] )); then
        die "${names[i]} ${!names[i]} overlaps Docker network $name ($subnet)"
      fi
    done
  done <<< "$subnets"
}

rollback_preparation() {
  trap '' INT TERM HUP
  local marker
  if [ -s "$state/token" ]; then
    marker="$(docker volume ls -q --filter "name=^$(marker_volume)$" \
      --filter "label=$MARKER_LABEL=$(cat "$state/token")")" || return 1
    if [ -n "$marker" ]; then docker volume rm "$marker" >/dev/null || return 1; fi
  fi
  rm -r -- "$state"
}

prepare_rehearsal() (
  [[ "$REHEARSAL_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$REHEARSAL_PORT" -le 65535 ] || die "invalid rehearsal port"
  # shellcheck disable=SC2016
  if timeout 2 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"' bash "$REHEARSAL_PORT" 2>/dev/null; then
    die "port $REHEARSAL_PORT is in use"
  fi
  local filter="label=com.docker.compose.project=$REHEARSAL_PROJECT" existing
  existing="$(docker ps -aq --filter "$filter" &&
    docker volume ls -q --filter "$filter" &&
    docker volume ls -q --filter "name=^${REHEARSAL_PROJECT}_" &&
    docker network ls -q --filter "$filter" &&
    docker network ls -q --filter "name=^${REHEARSAL_PROJECT}_")"
  [ -z "$existing" ] || die "project $REHEARSAL_PROJECT already exists"
  check_rehearsal_subnet
  mkdir -m 700 -- "$state" || die "rehearsal already recorded for this backup; run down first"
  trap 'if [ "$?" -ne 0 ]; then rollback_preparation; fi' EXIT
  trap 'exit 130' INT TERM HUP
  mkdir -- "$state/minio"
  cp -- "$INSTALL/compose.yaml" "$state/compose.yaml"
  # The bind-mounted script contains no secrets, and a non-root job must be able to read it.
  install -m 644 -- "$INSTALL/minio/setup.sh" "$state/minio/setup.sh"
  local svc source ref
  {
    printf 'services:\n  web:\n    networks: [frontend, rehearsal-edge]\n'
    if [ "$legacy" = 0 ]; then
      ref="$(backup_image web)"
      printf '    image: "%s"\n' "$ref"
      # Keep the source's image references even when the tools came from a newer ZIP.
      for svc in postgres minio minio-setup opensearch core-api db-setup admin-cli; do
        case "$svc" in
          db-setup|admin-cli) source=core-api;;
          minio-setup) source=minio;;
          *) source="$svc";;
        esac
        ref="$(backup_image "$source")"
        printf '  %s:\n    image: "%s"\n' "$svc" "$ref"
      done
    fi
    cat <<'YAML'
networks:
  frontend:
    internal: true
  # Only the web proxy needs a published port. The copied API and data services stay internal.
YAML
    if [ -n "$REHEARSAL_EDGE_SUBNET" ]; then
      printf '  rehearsal-edge:\n    ipam:\n      config:\n        - subnet: %s\n' "$REHEARSAL_EDGE_SUBNET"
    else
      printf '  rehearsal-edge: {}\n'
    fi
    if [ -n "$REHEARSAL_DATA_SUBNET" ]; then
      printf '  data:\n    ipam:\n      config:\n        - subnet: %s\n' "$REHEARSAL_DATA_SUBNET"
    fi
  } > "$state/isolation.yaml"
  cat > "$state/rehearsal.env" <<ENV
PENFII_HTTP_BIND=127.0.0.1
PENFII_HTTP_PORT=$REHEARSAL_PORT
PENFII_PUBLIC_URL=http://127.0.0.1:$REHEARSAL_PORT
PENFII_FRONTEND_SUBNET=$REHEARSAL_SUBNET
PENFII_TRUSTED_PROXIES=$REHEARSAL_SUBNET
PENFII_SMTP_HOST=
PENFII_SMTP_PORT=
PENFII_SMTP_SECURITY=
PENFII_SMTP_USER=
PENFII_SMTP_PASSWORD=
PENFII_SMTP_FROM=
PENFII_VAPID_PRIVATE_KEY=
PENFII_VAPID_SUBJECT=
PENFII_MCP_ENABLED=0
PENFII_MCP_DCR_ENABLED=0
ENV
  printf '%s\n' "$REHEARSAL_PROJECT" > "$state/project"
  printf '%s\n' "$SOURCE_PROJECT" > "$state/source-project"
  printf '%s\n' "$REHEARSAL_PORT" > "$state/port"
  local unique
  unique="$(mktemp "$state/owner.XXXXXXXXXXXX")"
  basename "$unique" > "$state/token"
  rm -- "$unique"
  docker volume create --label "$MARKER_LABEL=$(cat "$state/token")" "$(marker_volume)" >/dev/null
  check_marker
)

cmd_restore() {
  check_project
  say "restoring backup class: $backup_class"
  prepare_rehearsal
  trap 'rc=$?
        if [ "$rc" != 0 ]; then
          echo "Rehearsal incomplete. For cleanup: $0 down $dir" >&2 || :
        fi
        map_failure_status "$rc"' EXIT
  trap 'exit 130' INT TERM HUP

  say "starting PostgreSQL of $REHEARSAL_PROJECT"
  rh up -d --no-build --wait --wait-timeout 90 postgres
  local postgres_id
  postgres_id="$(rh ps -q postgres)"
  [ -n "$postgres_id" ] || die "the rehearsal PostgreSQL container is not running"
  [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$postgres_id")" = "$REHEARSAL_PROJECT" ] \
    || die "the PostgreSQL container is not the rehearsal's"
  [ "$(psql_in rh "SELECT count(*) FROM pg_tables WHERE schemaname = 'penfii'")" = 0 ] \
    || die "the rehearsal database is not empty"

  say "creating the database roles and restoring the dump"
  # shellcheck disable=SC2016
  rh run --rm --no-deps -T --entrypoint sh db-setup \
    -c 'admin-cli db-provision --owner-role "$PENFII_DB_OWNER_USER" --runtime-role "$PENFII_DB_RUNTIME_USER"'
  pg rh pg_restore -U penfii -d penfii --clean --if-exists --exit-on-error < "$dir/penfii.dump"
  # A dump carries no planner statistics. Without them a Ticket read on a large restored database can run into the
  # statement timeout until autovacuum has analyzed the tables, so analyze before anything reads the copy.
  psql_in rh "ANALYZE" > /dev/null
  # Keep the baseline from before migrations and background workers can modify the restored database.
  report rh > "$state/report-restored.txt"
  object_references rh > "$state/object-references.txt"

  say "restoring the file store"
  rh create --no-build minio
  local volume helper
  volume="$(file_volume "$REHEARSAL_PROJECT")"
  helper="$(volume_image rh)"
  docker run --rm -i --network none --mount "type=volume,src=$volume,dst=/data" \
    --entrypoint tar "$helper" -xzf - -C /data < "$dir/penfii-files.tar.gz"

  rh up -d --no-build --wait --wait-timeout 90 minio
  with_s3 rh probe > "$state/s3-account.txt"
  # Workers may retire historical unattached files as soon as core-api starts. Measure the archive first.
  if (hash_objects rh "$state/object-references.txt" "$state/.object-hashes.txt" root); then
    mv "$state/.object-hashes.txt" "$state/object-hashes.txt"
  else
    rm -f -- "$state/.object-hashes.txt"
    say "one or more snapshot objects could not be read; verification will fail"
  fi
  rh up -d --no-build --wait --wait-timeout 300
  say "restored $REHEARSAL_PROJECT on http://127.0.0.1:$REHEARSAL_PORT"
}

search_kinds() { awk '/^[a-z][a-z0-9_-]* +phase=/ {print $1}' | LC_ALL=C sort; }

verify_search() {
  local initial kinds rebuilt status
  initial="$(rh run --rm --no-deps -T admin-cli search-status)"
  kinds="$(search_kinds <<< "$initial")"
  [ -n "$kinds" ] || die "admin-cli reported no search kinds"
  [ "$(sort -u <<< "$kinds")" = "$kinds" ] || die "admin-cli reported duplicate search kinds"
  rebuilt="$(rh run --rm --no-deps -T admin-cli search-reindex)"
  grep '^rebuilt:' <<< "$rebuilt"
  status="$(rh run --rm --no-deps -T admin-cli search-status)"
  printf '%s\n' "$status"
  if grep -q '^prefix check:' <<< "$status"; then die "search index prefix check failed"; fi
  [ "$(search_kinds <<< "$status")" = "$kinds" ] || die "search kinds changed during reindex"
  [ "$(awk '/^[a-z][a-z0-9_-]* +phase=READY live=[^- ]/ {print $1}' <<< "$status" | LC_ALL=C sort)" = "$kinds" ] \
    || die "some search indices are not READY with live indices"
}

cmd_verify() (
  trap 'map_failure_status "$?"' EXIT
  load_rehearsal
  local result="$dir/verify.txt" dead expected="$state/report-restored.txt"
  trap 'rc=$?; echo "result FAILED" >> "$result" || :; map_failure_status "$rc"' EXIT
  {
    echo "verified $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "rehearsal_project $REHEARSAL_PROJECT"
    record_images rh
  } > "$result"
  echo "backup class: $backup_class" | tee -a "$result"
  if [ "$legacy" = 0 ] && ! diff -u <(grep '^image ' "$dir/manifest.txt") <(grep '^image ' "$result"); then
    echo "image references or IDs differ from the backup" | tee -a "$result"
  fi
  [ "$(curl --noproxy '*' --max-time 10 -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$REHEARSAL_PORT/readyz")" = 200 ] \
    || die "rehearsal /readyz did not return 200"
  echo "readyz 200" | tee -a "$result"

  if [ -n "$(backup_field backup_class)" ]; then
    expected="$dir/database-report.txt"
    diff -u "$expected" "$state/report-restored.txt" || die "the restored database differs from the snapshot report"
    cmp -s "$dir/object-references.txt" "$state/object-references.txt" || die "the restored object references differ from the snapshot"
  fi
  psql_in rh "$migrations_sql" > "$state/migrations-live.txt"
  grep '^migration ' "$expected" | diff -u - "$state/migrations-live.txt" || die "live migration history differs"
  printf 'database matched: %s migrations, %s table row counts\n' \
    "$(grep -c '^migration ' "$expected")" "$(grep -c '^rows ' "$expected")" | tee -a "$result"

  with_s3 rh list >/dev/null
  echo "object store readable (app account before setup: $(cat "$state/s3-account.txt"))" | tee -a "$result"
  verify_object_baseline | tee -a "$result"

  verify_search | tee -a "$result"
  dead="$(rh run --rm --no-deps -T admin-cli events-dead)"
  printf '%s\n' "$dead" | tee -a "$result"
  grep -qx 'dead deliveries: 0' <<< "$dead" || die "dead deliveries found"
  if [ "$backup_class" = best-effort ]; then
    echo "result BEST-EFFORT: rehearsal checks passed, point-in-time consistency unproven" | tee -a "$result"
    trap - EXIT
    exit 2
  fi
  echo "result OK (consistent)" | tee -a "$result"
  trap - EXIT
)

cmd_down() {
  load_rehearsal
  say "removing rehearsal project $REHEARSAL_PROJECT and its volumes"
  rh --profile cli down -v
  docker volume rm "$(marker_volume)" >/dev/null
  rm -r -- "$state"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  trap 'map_failure_status "$?"' EXIT
  case "${1:-}" in
    backup) shift; trap - EXIT; cmd_backup "$@";;
    restore|verify|down)
      [ "$#" = 2 ] || die "usage: $0 $1 DIR"
      lock_backup "$2"
      if [ "$1" != down ]; then check_backup; fi
      if [ "$1" = verify ]; then trap - EXIT; fi
      "cmd_$1";;
    *) sed -n '2,13p' "$0"; exit 1;;
  esac
fi
