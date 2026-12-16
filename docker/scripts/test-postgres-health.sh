#!/usr/bin/env bash
# usage: test-postgres-health.sh [COMPOSE_FILE ...]    (default: docker/compose.yaml and docker/install/compose.yaml)
#
# The postgres service must not be reported healthy before the real server listens on TCP.
#
# The postgres image first starts a temporary server that listens on its Unix socket only (listen_addresses=''), runs
# /docker-entrypoint-initdb.d, stops it, and only then starts the real server. A health check that asks over the socket
# (`pg_isready -U penfii`, the default) passes during that first phase, so `depends_on: service_healthy` releases db-setup,
# which connects over TCP and exits 1 with "Connection refused". Whether that happens depends on how long the first phase
# takes, so it showed up only now and then on a loaded machine.
#
# This test does not wait for it to happen: it holds the first phase open with an init script that waits for a release file
# (the order is controlled, not timed), then asks the service's own configured health check what it says in that phase and
# checks that it says "not ready" while a client on the network is refused, and that the check turns healthy only when a
# client on the network can connect and run a query. Each compose file is tested in its own throwaway Compose project; the
# containers, networks and volumes are removed at the end (PGHC_PREFIX changes the project name prefix). Needs Docker; pulls
# the postgres image of the compose file.
set -euo pipefail
cd "$(dirname "$0")/../.."

files=("$@")
[ "${#files[@]}" -gt 0 ] || files=(docker/compose.yaml docker/install/compose.yaml)
work="$(mktemp -d)"
project=""
fail=0
cleanup() {
  [ -z "$project" ] || docker compose -p "$project" --env-file "$work/env" -f "$compose" -f "$work/hold.yaml" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

sed '/=CHANGE_ME$/d' docker/.env.example > "$work/env"
for variable in POSTGRES_PASSWORD PENFII_DB_OWNER_PASSWORD PENFII_DB_RUNTIME_PASSWORD \
  PENFII_S3_ACCESS_KEY PENFII_S3_SECRET_KEY PENFII_S3_APP_ACCESS_KEY PENFII_S3_APP_SECRET_KEY; do
  printf '%s=%s\n' "$variable" "$(openssl rand -hex 16)" >> "$work/env"
done
password="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$work/env")"

# Runs once, in the temporary server's phase, and stays there until the test creates the release file.
cat > "$work/hold-init.sh" <<'HOLD'
touch /tmp/init-held
waited=0
while [ ! -e /tmp/init-release ] && [ "$waited" -lt 1200 ]; do sleep 0.1; waited=$((waited + 1)); done
HOLD
chmod 755 "$work/hold-init.sh"
cat > "$work/hold.yaml" <<YAML
services:
  postgres:
    volumes:
      - $work/hold-init.sh:/docker-entrypoint-initdb.d/00-hold.sh:ro
YAML

say() { printf '%s\n' "$*"; }
bad() { say "FAIL ($compose): $*"; fail=1; }

for compose in "${files[@]}"; do
  project="${PGHC_PREFIX:-penfii-pghc}-$(openssl rand -hex 4)"
  dc() { docker compose -p "$project" --env-file "$work/env" -f "$compose" -f "$work/hold.yaml" "$@"; }
  config="$(dc config --format json)"
  image="$(python3 -I -c 'import json,sys;print(json.load(sys.stdin)["services"]["postgres"]["image"])' <<<"$config")"
  # The check exactly as the file configures it.
  check="$(python3 -I -c 'import json,sys;t=json.load(sys.stdin)["services"]["postgres"]["healthcheck"]["test"];assert t[0]=="CMD-SHELL";print(t[1])' <<<"$config")"
  say "== $compose: health check \`$check\`"
  dc up -d --no-deps postgres >/dev/null

  held=0
  for _ in $(seq 1 600); do
    if dc exec -T postgres test -e /tmp/init-held 2>/dev/null; then held=1; break; fi
    sleep 0.1
  done
  [ "$held" = 1 ] || { bad "the init phase was not reached (the container did not start its init scripts)"; dc logs postgres | tail -20; dc down --volumes >/dev/null 2>&1; continue; }

  # Premise: in this phase a server answers on the socket and nothing answers on TCP. If the image stops doing that, this
  # test no longer tests anything and must be looked at.
  dc exec -T postgres pg_isready -U penfii -d penfii >/dev/null 2>&1 || bad "premise: the temporary server does not answer on the socket"
  if dc exec -T postgres pg_isready -h 127.0.0.1 -U penfii -d penfii >/dev/null 2>&1; then bad "premise: the temporary server answers on TCP"; fi
  if docker run --rm --network "${project}_data" "$image" pg_isready -h postgres -U penfii -d penfii >/dev/null 2>&1; then
    bad "premise: a client on the network reaches the temporary server"
  fi

  # What the file's own health check says now. It must say "not ready".
  if dc exec -T postgres sh -c "$check" >/dev/null 2>&1; then
    bad "the health check passes while only the temporary init server is up: db-setup would be released and get 'Connection refused'"
  else
    say "ok: the health check does not pass during the init phase"
  fi

  # Let the init phase finish, then the check must turn healthy, and from that moment a client on the network connects.
  dc exec -T postgres touch /tmp/init-release
  status=""
  for _ in $(seq 1 240); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q postgres)" 2>/dev/null || true)"
    [ "$status" = healthy ] && break
    sleep 0.5
  done
  if [ "$status" != healthy ]; then
    bad "the service did not become healthy after the init phase ended (status: ${status:-unknown})"
  elif docker run --rm --network "${project}_data" -e PGPASSWORD="$password" "$image" \
      psql -X -h postgres -U penfii -d penfii -Atc 'select 1' 2>"$work/psql.err" | grep -qx 1; then
    say "ok: healthy, and a client on the network connects over TCP"
  else
    bad "healthy, but a client on the network cannot connect: $(cat "$work/psql.err")"
  fi
  dc down --volumes --remove-orphans >/dev/null 2>&1
  project=""
done
exit "$fail"
