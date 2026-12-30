#!/usr/bin/env bash
set -euo pipefail

e2e_dir="$(cd "$(dirname "$0")" && pwd -P)"
cd "$(dirname "$0")/../.."
repo="$(cd .. && pwd -P)"
# What was tested, for the run record (support/runRecord.ts reads it): the commit, its tree, and the tree of the working copy
# that the browsers actually ran against (tracked and untracked files that are not ignored; equal to `tree` when clean).
# The working tree is read through a temporary index; the repository's own index is not touched.
record_source() {
  local folder=$1 index
  shift
  index="$(mktemp)"
  cp "$(git -C "$repo" rev-parse --path-format=absolute --git-path index)" "$index"
  {
    printf 'commit=%s\n' "$(git -C "$repo" rev-parse HEAD)"
    printf 'tree=%s\n' "$(git -C "$repo" rev-parse 'HEAD^{tree}')"
    printf 'working_tree=%s\n' "$(GIT_INDEX_FILE="$index" git -C "$repo" add -A . && GIT_INDEX_FILE="$index" git -C "$repo" write-tree)"
    printf 'branch=%s\n' "$(git -C "$repo" rev-parse --abbrev-ref HEAD)"
    printf 'command=%s\n' "$*"
    printf 'profile=%s\n' "${E2E_STACK_PROFILE:-default}"
    printf 'started=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$folder/source.txt"
  rm -f "$index"
}
if [[ ${1:-} == --external ]]; then
  shift
  : "${E2E_BASE_URL:?set E2E_BASE_URL to the test stack to use}"
  artifacts="${E2E_ARTIFACTS_DIR:-$PWD/apps/e2e/runs/external-$(date -u +%Y%m%dT%H%M%SZ)-$$}"
  mkdir -p "$artifacts"
  chmod 700 "$artifacts"
  printf 'E2E artifacts: %s\n' "$artifacts"
  record_source "$artifacts" run.sh --external "$@"
  E2E_ARTIFACTS_DIR="$artifacts" E2E_RUNNER=host npm test -w @penfii/e2e -- "$@"
  exit $?
fi

docker_local=(env -i "PATH=$PATH" "HOME=$HOME" docker --host unix:///var/run/docker.sock)
source "$e2e_dir/networks.sh"
remove_stack() {
  if "${docker_local[@]}" container inspect "$project-playwright" >/dev/null 2>&1; then
    "${docker_local[@]}" rm -f "$project-playwright" >/dev/null || return
  fi
  "${compose[@]}" down --volumes --remove-orphans || return
  local service
  for service in core-api web opensearch runner; do
    if "${docker_local[@]}" image inspect "$project-$service:local" >/dev/null 2>&1; then
      "${docker_local[@]}" image rm "$project-$service:local" >/dev/null || return
    fi
  done
  rm -f "$settings"
}
set_compose_command() {
  compose=("${docker_local[@]}" compose --project-name "$project" --env-file "$settings"
    -f "$repo/docker/compose.yaml" -f "$repo/docker/compose.e2e.yaml")
  # The TLS front is part of the stack only for the `tls` profile; a --clean run does not know the profile, and `down
  # --remove-orphans` removes the service all the same.
  if [[ "${stack_profile:-}" == tls ]]; then compose+=(-f "$repo/docker/compose.e2e-tls.yaml"); fi
}
if [[ ${1:-} == --clean ]]; then
  project="${2:-}"
  [[ "$project" =~ ^penfii-e2e-[a-f0-9]{16}$ && $# == 2 ]] || {
    echo 'Usage: run.sh --clean penfii-e2e-<16 hex digits>' >&2
    exit 2
  }
  settings="$PWD/apps/e2e/runs/$project/compose.env"
  if [[ ! -f "$settings" ]] || ! grep -Fxq "E2E_PROJECT=$project" "$settings"; then
    echo "Missing saved settings for $project" >&2
    exit 2
  fi
  set_compose_command
  remove_stack
  exit
fi

mkdir -p "$PWD/apps/e2e/runs"
# The browser runs in the disposable web container's network namespace by default (`docker`). On the host (`host`) Chromium
# watches the host's interfaces: every container another stack starts or stops (each `compose run --rm admin-cli` of its
# seeding adds and removes a veth) is a network change to it, and it fails requests waiting for a connection with
# net::ERR_NETWORK_CHANGED. In a namespace of its own it sees none of that (fix2 step 5: 0 of 774 against 609 failures in
# the same 25 s of churn).
runner_kind="${E2E_RUNNER:-docker}"
case "$runner_kind" in
  host|docker) ;;
  *) echo 'E2E_RUNNER must be host or docker' >&2; exit 2 ;;
esac
# The stack profile. `default` has a Web Push (VAPID) key; `no-vapid` is the same stack started without one, the state of a
# server whose operator has not set Web Push up (pfi036-038 "a server without a VAPID key"); nothing else differs.
stack_profile="${E2E_STACK_PROFILE:-default}"
case "$stack_profile" in
  default|no-vapid) ;;
  # `tls`: the default stack behind a TLS front with a certificate of a CA made for this run, at https://penfii-e2e.test:8443,
  # a non-loopback https address with real certificate validation (no error is ignored). Chromium and WebKit trust the CA;
  # Firefox cannot be given one (runner/Dockerfile), so it is refused.
  tls)
    [[ "$runner_kind" == docker ]] || { echo 'E2E_STACK_PROFILE=tls needs the docker runner' >&2; exit 2; }
    case ",${E2E_BROWSERS:-chromium}," in
      *,firefox,*) echo 'E2E_STACK_PROFILE=tls cannot run Firefox: no way to trust a private CA in it was found (docs/development.md)' >&2; exit 2 ;;
    esac ;;
  *) echo 'E2E_STACK_PROFILE must be default, no-vapid or tls' >&2; exit 2 ;;
esac
project="penfii-e2e-$(openssl rand -hex 8)"
artifacts="$PWD/apps/e2e/runs/$project"
mkdir -m 700 "$artifacts"
# A caller that needs this run's folder (scripts/ci/e2e_release.py) names a file to write it to.
[[ -z "${E2E_ARTIFACTS_FILE:-}" ]] || printf '%s\n' "$artifacts" > "$E2E_ARTIFACTS_FILE"
settings="$artifacts/compose.env"
install -m 600 /dev/null "$settings"
sed '/=CHANGE_ME$/d' "$repo/docker/.env.example" > "$settings"
printf '\nE2E_PROJECT=%s\n' "$project" >> "$settings"
for variable in POSTGRES_PASSWORD PENFII_DB_OWNER_PASSWORD PENFII_DB_RUNTIME_PASSWORD \
  PENFII_S3_ACCESS_KEY PENFII_S3_SECRET_KEY PENFII_S3_APP_ACCESS_KEY PENFII_S3_APP_SECRET_KEY; do
  printf '%s=%s\n' "$variable" "$(openssl rand -hex 16)" >> "$settings"
done

tls_host=penfii-e2e.test
tls_origin="https://$tls_host:8443"
if [[ "$stack_profile" == tls ]]; then
  # A CA and one server certificate for this run, in files that only this run's containers read (the key of a certificate of a
  # test name that exists nowhere else); the CA certificate is trusted by the runner image, its key is not kept.
  tls_dir="$artifacts/tls"
  mkdir -m 755 "$tls_dir" "$tls_dir/runner"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$tls_dir/ca.key" -out "$tls_dir/ca.crt" -days 2 -subj '/CN=Penfii E2E Test CA' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout "$tls_dir/leaf.key" -out "$tls_dir/leaf.csr" -subj "/CN=$tls_host" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$tls_host" > "$tls_dir/ext.cnf"
  openssl x509 -req -in "$tls_dir/leaf.csr" -CA "$tls_dir/ca.crt" -CAkey "$tls_dir/ca.key" -CAcreateserial -out "$tls_dir/leaf.crt" -days 2 \
    -extfile "$tls_dir/ext.cnf" 2>/dev/null
  rm -f "$tls_dir/ca.key" "$tls_dir/ca.srl" "$tls_dir/leaf.csr"
  chmod 644 "$tls_dir/leaf.key"
  printf '{\n\tauto_https off\n\tadmin off\n}\n%s {\n\ttls /etc/e2e-tls/leaf.crt /etc/e2e-tls/leaf.key\n\treverse_proxy web:8080\n}\n' "$tls_origin" > "$tls_dir/Caddyfile"
  cp "$tls_dir/ca.crt" "$tls_dir/runner/ca.crt"
  cp "$PWD/apps/e2e/runner/Dockerfile" "$PWD/apps/e2e/runner/with-ca.sh" "$tls_dir/runner/"
  printf 'E2E_TLS_DIR=%s\n' "$tls_dir" >> "$settings"
fi

# Both Docker's endpoint and Compose's interpolation environment are explicit.
set_compose_command
# E2E_FAULTS=1: a spec that stops services of this stack asks for it in a file (support/faults.ts); only these exist.
faults_pid=''
serve_faults() {
  local ask base status
  while sleep 0.2; do
    for ask in "$artifacts"/faults/*.ask; do
      [[ -f "$ask" ]] || continue
      base="${ask%.ask}" status=0
      case "$(<"$ask")" in
        stop-storage) "${compose[@]}" stop minio ;;
        start-storage) "${compose[@]}" up -d --no-deps --wait minio ;;
        stop-core) "${compose[@]}" stop core-api ;;
        start-core) "${compose[@]}" up -d --no-deps --no-build --wait core-api ;;
        doctor) "${compose[@]}" run --rm -T --no-deps admin-cli doctor ;;
        *) false ;;
      esac > "$base.out" 2>&1 || status=$?
      rm -f "$ask"
      printf '%s' "$status" > "$base.done"
    done
  done
}
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$faults_pid" ]]; then kill "$faults_pid" 2>/dev/null || true; wait "$faults_pid" 2>/dev/null || true; fi
  if ((status != 0)); then
    "${compose[@]}" ps -a > "$artifacts/compose-ps.txt" 2>&1 || true
    "${compose[@]}" logs --no-color > "$artifacts/compose.log" 2>&1 || true
  fi
  # Reports and traces are evidence; their age-based cleanup is explicit and never removes retained stacks.
  find "$PWD/apps/e2e/runs" -mindepth 1 -maxdepth 1 -type d -mtime +30 ! -name 'penfii-e2e-*' -exec rm -rf -- {} + 2>/dev/null || true
  if [[ "${E2E_KEEP_STACK:-0}" == 1 ]]; then
    echo "E2E stack retained: $project (settings and logs: $artifacts)"
    exit "$status"
  fi
  remove_stack || status=1
  echo "E2E artifacts: $artifacts"
  exit "$status"
}
trap cleanup EXIT
test_pid=''
interrupt() {
  if [[ -n "$test_pid" ]]; then
    kill -TERM -- "-$test_pid" 2>/dev/null || true
    wait "$test_pid" 2>/dev/null || true
  fi
  exit "$1"
}
trap 'interrupt 130' INT
trap 'interrupt 143' TERM

echo "E2E project: $project (artifacts: $artifacts)"
"${compose[@]}" build core-api web opensearch
# Docker allocates two loopback ports atomically. Caddy can start before its upstream.
make_networks
"${compose[@]}" up -d --no-deps --no-build web mailpit
web="$("${compose[@]}" port web 8080)"
mail="$("${compose[@]}" port mailpit 8025)"
subnet="$("${docker_local[@]}" network inspect --format '{{(index .IPAM.Config 0).Subnet}}' "${project}_frontend")"
[[ "$web" == 127.0.0.1:* && "$mail" == 127.0.0.1:* && -n "$subnet" ]]
printf 'project=%s\nweb=%s\nmail=%s\nfrontend=%s\n' "$project" "$web" "$mail" "$subnet" | tee "$artifacts/stack.txt"
app_origin="http://$web"
mail_origin="http://$mail"
if [[ "$runner_kind" == docker ]]; then
  # The browser container shares web's network namespace, including its loopback.
  app_origin=http://127.0.0.1:8080
  mail_origin=http://mailpit:8025
fi
if [[ "$stack_profile" == tls ]]; then app_origin="$tls_origin"; fi
printf '\nPENFII_PUBLIC_URL=%s\nPENFII_TRUSTED_PROXIES=%s\n' "$app_origin" "$subnet" >> "$settings"
# The MCP gateway and client registration, for the specs that make their own token (support/mcpGrant.ts); this stack is disposable.
printf 'PENFII_MCP_ENABLED=1\nPENFII_MCP_DCR_ENABLED=1\n' >> "$settings"
# A short access-token lifetime (seconds) for the expiry check of pfi113-token-expiry.spec.ts; the default lifetime is one hour.
if [[ -n "${E2E_MCP_ACCESS_TTL_SECONDS:-}" ]]; then
  [[ "$E2E_MCP_ACCESS_TTL_SECONDS" =~ ^[0-9]+$ ]] || { echo 'E2E_MCP_ACCESS_TTL_SECONDS must be a number of seconds' >&2; exit 2; }
  printf 'PENFII_MCP_ACCESS_TTL_SECONDS=%s\n' "$E2E_MCP_ACCESS_TTL_SECONDS" >> "$settings"
fi
if [[ "$stack_profile" == default ]]; then
  printf 'PENFII_VAPID_SUBJECT=mailto:e2e@example.test\n' >> "$settings"
  "${compose[@]}" run --rm -T --no-deps admin-cli vapid-keys >> "$settings"
fi
"${compose[@]}" up -d --no-build --wait --wait-timeout 300

seed=(env -i "PATH=$PATH" "HOME=$HOME"
  "E2E_PASSWORD=${E2E_PASSWORD:-}" "E2E_PASSWORD_A=${E2E_PASSWORD_A:-}" "E2E_PASSWORD_B=${E2E_PASSWORD_B:-}")
"${seed[@]}" apps/e2e/seed.sh --fresh "${compose[@]}" | tee "$artifacts/seed.txt"
workspace="$(awk '$1 == "workspace_id" {print $2; exit}' "$artifacts/seed.txt")"
[[ "$workspace" =~ ^[a-f0-9-]{36}$ ]]
for family in security multi-user; do
  "${seed[@]}" "E2E_WORKSPACE_ID=$workspace" "apps/e2e/seed-$family.sh" --fresh "${compose[@]}" |
    tee -a "$artifacts/seed.txt"
done
"${seed[@]}" "E2E_WORKSPACE_ID=$workspace" apps/e2e/seed-second-workspace.sh --fresh "${compose[@]}" |
  tee -a "$artifacts/seed.txt"
"${compose[@]}" exec -T postgres psql -X -U penfii -d penfii -v ON_ERROR_STOP=1 -Atc '
  SELECT (SELECT count(*) FROM penfii.workspaces) AS workspaces,
         (SELECT count(*) FROM penfii.users) AS users,
         (SELECT count(*) FROM penfii.projects) AS projects,
         (SELECT count(*) FROM penfii.files) AS files;
  SELECT role, count(*) FROM penfii.workspace_members GROUP BY role ORDER BY role;
' > "$artifacts/seed-state.txt"

# Account overrides and endpoints from a previous (external) run must not reach these fixtures.
record_source "$artifacts" run.sh "$@"
test_env=("E2E_RUNNER=$runner_kind" "E2E_ARTIFACTS_DIR=$artifacts" "E2E_STACK_PROFILE=$stack_profile" "E2E_MCP_OAUTH=1" "E2E_SECOND_WORKSPACE=1" "E2E_BASE_URL=$app_origin" "E2E_MAILPIT=$mail_origin" "E2E_EMAIL_MEMBER=mu-member@example.test"
  "E2E_BROWSERS=${E2E_BROWSERS:-chromium}" "E2E_MULTI_USER=${E2E_MULTI_USER:-}" "E2E_MCP_ACCESS_TTL_SECONDS=${E2E_MCP_ACCESS_TTL_SECONDS:-}"
  "E2E_MU_ENGINES=${E2E_MU_ENGINES:-}" "E2E_MU_LOG=$artifacts/multi-user.jsonl" "E2E_LARGE_BOARD_TICKETS=${E2E_LARGE_BOARD_TICKETS:-}" "E2E_MEASURE_TICKETS=${E2E_MEASURE_TICKETS:-}"
  "E2E_PASSWORD=${E2E_PASSWORD:-}" "E2E_PASSWORD_A=${E2E_PASSWORD_A:-}" "E2E_PASSWORD_B=${E2E_PASSWORD_B:-}"
  "E2E_PASSWORD_MFA=${E2E_PASSWORD_MFA:-}" "E2E_PASSWORD_PASSWORD=${E2E_PASSWORD_PASSWORD:-}")
if [[ "$stack_profile" == tls ]]; then
  # The address is named again as the remote origin (as for any stack that is not on loopback); `E2E_STACK_TLS` tells the MCP
  # sign-in helper that this stack is the one run.sh made for this run.
  test_env+=("E2E_REMOTE_ORIGIN=$app_origin" "E2E_STACK_TLS=1" "NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/penfii-e2e-test-ca.crt")
fi
if [[ "${E2E_FAULTS:-}" == 1 ]]; then
  mkdir "$artifacts/faults"
  test_env+=("E2E_FAULTS=1" "E2E_FAULTS_DIR=$artifacts/faults")
  serve_faults &
  faults_pid=$!
fi
if [[ "$runner_kind" == docker ]]; then
  docker_env=()
  for setting in "${test_env[@]}"; do docker_env+=(-e "$setting"); done
  web_container="$("${compose[@]}" ps -q web)"
  runner_image=mcr.microsoft.com/playwright:v1.66.1-noble
  runner_network="container:$web_container"
  runner_wrapper=()
  if [[ "$stack_profile" == tls ]]; then
    # The runner joins the stack's network (to reach penfii-e2e.test, a name Docker's DNS gives the TLS front) and trusts the run's CA.
    "${docker_local[@]}" build -q -t "$project-runner:local" -f "$tls_dir/runner/Dockerfile" "$tls_dir/runner" >/dev/null
    runner_image="$project-runner:local"
    runner_network="${project}_frontend"
    runner_wrapper=(/usr/local/bin/e2e-with-ca)
  fi
  runner=("${docker_local[@]}" run --rm --init --name "$project-playwright" --network "$runner_network"
    --shm-size 1g --user "$(id -u):$(id -g)"
    -v "$PWD:$PWD" -v "$(dirname "$PWD")/contracts:$(dirname "$PWD")/contracts:ro" -w "$PWD" -e HOME=/tmp "${docker_env[@]}" "$runner_image" "${runner_wrapper[@]}")
else
  runner=(env -i "PATH=$PATH" "HOME=$HOME" "${test_env[@]}")
  if [[ -v PLAYWRIGHT_BROWSERS_PATH ]]; then
    runner+=("PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH")
  fi
  if [[ -v PW_EXTRA_LIBS ]]; then
    runner+=("PW_EXTRA_LIBS=$PW_EXTRA_LIBS")
    runner+=("LD_LIBRARY_PATH=${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}$PW_EXTRA_LIBS")
  fi
  if [[ -v GIO_EXTRA_MODULES ]]; then
    runner+=("GIO_EXTRA_MODULES=$GIO_EXTRA_MODULES")
  fi
  if [[ -v PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS ]]; then
    runner+=("PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=$PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS")
  fi
fi
# The child shell expands the log path and arguments; setsid lets us cancel that job alone.
# shellcheck disable=SC2016
setsid bash -o pipefail -c 'log=$1; shift; "$@" | tee "$log"' e2e "$artifacts/playwright.log" \
  "${runner[@]}" npm test -w @penfii/e2e -- "$@" &
test_pid=$!
wait "$test_pid"
