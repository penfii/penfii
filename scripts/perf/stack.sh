#!/usr/bin/env bash
# A disposable Penfii stack for the load tests of PFI-264, in its own Compose project penfii-perf-<name>.
#
#   scripts/perf/stack.sh up   RUN_DIR      build (or use PERF_IMAGE_PREFIX), start, bootstrap the first owner
#   scripts/perf/stack.sh dc   RUN_DIR ...  docker compose of that stack
#   scripts/perf/stack.sh down RUN_DIR      remove its containers, networks and volumes (images stay)
#
# Settings: PERF_PROJECT (penfii-perf-<run dir name>), PERF_IMAGE_PREFIX and PERF_IMAGE_TAG (use these images, for
# example ghcr.io/penfii and v0.7.2, instead of building this checkout), PERF_SERVER_CPUS (0-3),
# PERF_SUBNET (172.29.236.0/24), PERF_DATA_SUBNET (172.29.237.0/26).
set -euo pipefail
[ "$#" -ge 2 ] || { sed -n '2,11p' "$0"; exit 2; }
here="$(cd "$(dirname "$0")" && pwd)"; root="$(cd "$here/../.." && pwd)"
cmd=$1; mkdir -p "$2"; run="$(cd "$2" && pwd)"; shift 2

dc() { docker compose --env-file "$run/env" -f "$root/docker/compose.yaml" -f "$here/perf.compose.yaml" "$@"; }
random() { python3 -I -c 'import secrets;print(secrets.token_hex(16))'; }

write_env() {
  local name; name="${PERF_PROJECT:-penfii-perf-$(basename "$run" | tr 'A-Z_.' 'a-z--')}"
  [[ "$name" == penfii-perf-* ]] || { echo "PERF_PROJECT must start with penfii-perf-" >&2; exit 2; }
  local port; port="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
  local core web search
  if [ -n "${PERF_IMAGE_PREFIX:-}" ]; then
    local tag="${PERF_IMAGE_TAG:?set PERF_IMAGE_TAG with PERF_IMAGE_PREFIX}"
    core="$PERF_IMAGE_PREFIX/core-api:$tag" web="$PERF_IMAGE_PREFIX/web:$tag" search="$PERF_IMAGE_PREFIX/opensearch:$tag"
  else
    core=penfii-perf-core-api:local web=penfii-perf-web:local search=penfii-perf-opensearch:local
  fi
  (umask 077; cat > "$run/env" <<ENV
COMPOSE_PROJECT_NAME=$name
PERF_CORE_IMAGE=$core
PERF_WEB_IMAGE=$web
PERF_OPENSEARCH_IMAGE=$search
PERF_SERVER_CPUS=${PERF_SERVER_CPUS:-0-3}
PERF_SUBNET=${PERF_SUBNET:-172.29.236.0/24}
PERF_DATA_SUBNET=${PERF_DATA_SUBNET:-172.29.237.0/26}
PENFII_HTTP_PORT=$port
PENFII_PUBLIC_URL=http://127.0.0.1:$port
PENFII_FRONTEND_SUBNET=${PERF_SUBNET:-172.29.236.0/24}
POSTGRES_PASSWORD=$(random)
PENFII_DB_OWNER_PASSWORD=$(random)
PENFII_DB_RUNTIME_PASSWORD=$(random)
PENFII_S3_ACCESS_KEY=$(random)
PENFII_S3_SECRET_KEY=$(random)
PENFII_S3_APP_ACCESS_KEY=$(random)
PENFII_S3_APP_SECRET_KEY=$(random)
PENFII_SESSION_TTL_SECONDS=172800
PENFII_MESSAGE_BODY_MAX_BYTES=65536
PENFII_INVITE_TTL_SECONDS=604800
PENFII_FILE_MAX_BYTES=104857600
PENFII_MESSAGE_FILE_MAX_COUNT=10
PENFII_MESSAGE_FILE_MAX_BYTES=209715200
PENFII_MCP_ENABLED=1
PENFII_MCP_DCR_ENABLED=1
ENV
  )
}

case "$cmd" in
  up)
    [ ! -e "$run/env" ] || { echo "$run/env exists: use a new run directory" >&2; exit 1; }
    write_env
    [ -n "${PERF_IMAGE_PREFIX:-}" ] || dc build core-api web opensearch
    dc up -d --wait
    random > "$run/password"; chmod 600 "$run/password"
    { printf 'Qa1-'; cat "$run/password"; } | tr -d '\n' > "$run/password.new"; mv "$run/password.new" "$run/password"
    dc run --rm -T admin-cli bootstrap --email qa-perf-owner@example.test --display-name "QA perf owner" \
      --workspace-name qa-perf --time-zone Asia/Seoul --password-stdin < "$run/password" >/dev/null
    echo "up: $(grep ^PENFII_PUBLIC_URL= "$run/env" | cut -d= -f2)";;
  dc) dc "$@";;
  down) dc --profile cli down -v --remove-orphans;;
  *) echo "unknown command $cmd" >&2; exit 2;;
esac
