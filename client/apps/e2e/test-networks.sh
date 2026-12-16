#!/usr/bin/env bash
# Checks networks.sh (the subnets of an E2E run's two networks), run by scripts/ci/docker.sh:
#  - the subnets it picks are two different, aligned /26 inside the pool, over many draws;
#  - when Docker says a subnet is taken, it picks again (the order is controlled: the stand-in for `docker compose up --no-start`
#    refuses the first calls), writes only the last pick to the settings file, and removes what the failed try made;
#  - any other error stops at once, and a pool that is always taken ends after six tries with a message;
#  - the sentence it looks for is what Docker really says for a subnet that overlaps another network.
# Needs bash and, for the last check, Docker (it makes and removes one network named penfii-netcheck-*).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
source "$here/networks.sh"
work="$(mktemp -d)"
probe=""
cleanup() { [ -z "$probe" ] || docker network rm "$probe" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT
fail=0
bad() { echo "FAIL: $*"; fail=1; }

# 1. Picks.
RANDOM=7
for pool in 172.30.0.0/16 172.28.0.0/16 10.7.8.0/24 192.168.64.0/18; do
  prefix=${pool#*/}
  base=$(ip_to_int "${pool%/*}")
  size=$((1 << (32 - prefix)))
  for _ in $(seq 1 500); do
    picked="$(pick_subnets "$pool")"
    read -r first second <<< "$picked"
    a=$(ip_to_int "${first%/*}"); b=$(ip_to_int "${second%/*}")
    [ "${first#*/}" = 26 ] && [ "${second#*/}" = 26 ] || { bad "$pool: not /26: $picked"; break; }
    ((a % 64 == 0 && b % 64 == 0)) || { bad "$pool: not aligned: $picked"; break; }
    ((a >= base && a + 64 <= base + size && b >= base && b + 64 <= base + size)) || { bad "$pool: outside the pool: $picked"; break; }
    ((a != b)) || { bad "$pool: the same block twice: $picked"; break; }
  done
done
for pool in 172.30.0.0 172.30.0.0/25 172.30.0.0/7 nonsense '172.30.0.0/16;x'; do
  if pick_subnets "$pool" >/dev/null 2>&1; then bad "pool '$pool' was accepted"; fi
done
echo "ok: picks are two different aligned /26 inside the pool"

# 2. The retry, with a stand-in for compose.
settings="$work/compose.env"
stub_compose() {
  echo "$* $(sed -n 's/^E2E_FRONTEND_SUBNET=//p' "$settings")" >> "$work/calls"
  case "$1" in
    up)
      tries=$(grep -c '^up' "$work/calls" || true)
      if [ "$tries" -le "${STUB_REFUSE:-0}" ]; then echo "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space" >&2; return 1; fi
      if [ -n "${STUB_ERROR:-}" ]; then echo "$STUB_ERROR" >&2; return 1; fi ;;
  esac
  return 0
}
compose=(stub_compose)
run_case() { : > "$work/calls"; printf 'E2E_PROJECT=x\n' > "$settings"; "$@"; }

STUB_REFUSE=2 run_case make_networks >"$work/out" 2>&1 || bad "two refusals: make_networks failed: $(cat "$work/out")"
[ "$(grep -c '^up' "$work/calls")" = 3 ] || bad "two refusals: expected 3 tries, got $(grep -c '^up' "$work/calls")"
[ "$(grep -c '^down' "$work/calls")" = 2 ] || bad "two refusals: expected the 2 failed tries to be removed, got $(grep -c '^down' "$work/calls")"
[ "$(grep -c '^E2E_FRONTEND_SUBNET=' "$settings")" = 1 ] && [ "$(grep -c '^E2E_DATA_SUBNET=' "$settings")" = 1 ] || bad "settings hold more than the last pick: $(cat "$settings")"
grep -qx 'E2E_PROJECT=x' "$settings" || bad "the retry removed other settings"
grep -q "networks: frontend $(sed -n 's/^E2E_FRONTEND_SUBNET=//p' "$settings"), data $(sed -n 's/^E2E_DATA_SUBNET=//p' "$settings")" "$work/out" || bad "the message does not name the subnets that were kept"
echo "ok: a refused subnet is picked again and only the last pick is kept"

STUB_REFUSE=0 STUB_ERROR='Error response from daemon: pull access denied for x' run_case make_networks >"$work/out" 2>&1 && bad "another error was retried as success"
[ "$(grep -c '^up' "$work/calls")" = 1 ] && ! grep -q '^down' "$work/calls" || bad "another error must stop at once, without a second try"
STUB_REFUSE=99 run_case make_networks >"$work/out" 2>&1 && bad "a pool that is always taken ended well"
[ "$(grep -c '^up' "$work/calls")" = 6 ] || bad "expected six tries, got $(grep -c '^up' "$work/calls")"
grep -q 'No free subnet in E2E_SUBNET_POOLS' "$work/out" || bad "no message for a pool that is always taken"
E2E_SUBNET_POOLS='10.1.0.0/24 10.2.0.0/24' STUB_REFUSE=1 run_case make_networks >/dev/null 2>&1
grep -q '^up .* 10\.1\.0\.' "$work/calls" && grep -q '^up .* 10\.2\.0\.' "$work/calls" || bad "a refused try must move on to the next pool: $(cat "$work/calls")"
( E2E_SUBNET_POOLS='nonsense' STUB_REFUSE=0 run_case make_networks >"$work/out" 2>&1 ) && bad "a bad pool was accepted by make_networks"
echo "ok: another error stops at once, six tries at most, a bad pool is refused"

# 3. Docker's own words for an overlap, and the flags of the command make_networks runs (the stand-in above cannot tell
# whether `docker compose up` knows them; `create` has no --no-deps, which only a real run showed).
if docker info >/dev/null 2>&1; then
  help="$(docker compose up --help 2>&1 || true)"
  used="$(sed -n 's/.*"${compose\[@\]}" \(up .*\) web mailpit postgres.*/\1/p' "$here/networks.sh")"
  [ -n "$used" ] || bad "could not find the compose command in networks.sh"
  for flag in $used; do
    case "$flag" in --*) grep -q -- "$flag" <<< "$help" || bad "docker compose up has no $flag" ;; esac
  done
  echo "ok: docker compose up knows the flags make_networks uses ($used)"
  made=0
  for _ in 1 2 3 4 5 6; do
    picked="$(pick_subnets 172.30.0.0/16)"
    subnet="${picked% *}"
    probe="penfii-netcheck-$(openssl rand -hex 4)"
    if docker network create --subnet "$subnet" "$probe" >/dev/null 2>&1; then made=1; break; fi
    probe=""
  done
  if [ "$made" = 1 ]; then
    message="$(docker network create --subnet "$subnet" "$probe-again" 2>&1 || true)"
    docker network rm "$probe-again" >/dev/null 2>&1 || true
    if grep -Eq 'Pool overlaps|invalid pool request|fully subnetted' <<< "$message"; then
      echo "ok: Docker's answer for an overlapping subnet is matched: $message"
    else
      bad "Docker's answer for an overlapping subnet is not matched by make_networks: $message"
    fi
  else
    echo "skipped: no free /26 to make a probe network in 172.30.0.0/16"
  fi
else
  echo "skipped: Docker is not available for the check of its error text"
fi
exit "$fail"
