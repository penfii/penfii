#!/usr/bin/env bash
# Sourced by run.sh (and tested by test-networks.sh): the subnets of a run's two networks.
# Each stack has two networks. Docker gives a network without a subnet a whole /16 of its default pools (172.17.0.0/16 to
# 172.31.0.0/16 and 192.168.0.0/16 in /20s: about 30 in all), so a few stacks next to each other, with the other things on the
# machine, end in "all predefined address pools have been fully subnetted". Each network of a run therefore gets a /26 that
# run.sh picks at random from a pool of its own (E2E_SUBNET_POOLS: space-separated CIDRs of /24 or wider, default two /16 that
# the default pools reach late), so all stacks together use one /16 of Docker's pools instead of two for each stack. Docker
# refuses a subnet that overlaps another network ("Pool overlaps"), which is what makes the pick safe against a second run
# picking at the same moment: the loser picks again. The daemon's configuration is not touched.
ip_to_int() { local IFS=.; set -- $1; echo $(( ($1 << 24) + ($2 << 16) + ($3 << 8) + $4 )); }
int_to_ip() { echo "$(( ($1 >> 24) & 255 )).$(( ($1 >> 16) & 255 )).$(( ($1 >> 8) & 255 )).$(( $1 & 255 ))"; }
pick_subnets() { # POOL -> two different /26 subnets of it
  local pool=$1 base prefix blocks a b
  [[ "$pool" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] || return 1
  prefix=${pool#*/}
  ((prefix >= 8 && prefix <= 24)) || return 1
  base=$(ip_to_int "${pool%/*}")
  base=$((base & ~((1 << (32 - prefix)) - 1)))
  blocks=$((1 << (26 - prefix)))
  a=$(((RANDOM * 32768 + RANDOM) % blocks))
  b=$(((a + 1 + (RANDOM * 32768 + RANDOM) % (blocks - 1)) % blocks))
  echo "$(int_to_ip $((base + a * 64)))/26 $(int_to_ip $((base + b * 64)))/26"
}
# Picks the subnets and makes both networks (by creating, not starting, web, mailpit and postgres: the full start comes later)
# and retries with new subnets, up to six times, when Docker says a subnet is taken.
make_networks() {
  local pools attempt pool picked out
  read -r -a pools <<< "${E2E_SUBNET_POOLS:-172.30.0.0/16 172.28.0.0/16}"
  for attempt in 1 2 3 4 5 6; do
    pool="${pools[(attempt - 1) % ${#pools[@]}]}"
    picked="$(pick_subnets "$pool")" || { echo "E2E_SUBNET_POOLS: '$pool' is not an IPv4 CIDR of /8 to /24" >&2; exit 2; }
    sed -i '/^E2E_\(FRONTEND\|DATA\)_SUBNET=/d' "$settings"
    printf 'E2E_FRONTEND_SUBNET=%s\nE2E_DATA_SUBNET=%s\n' "${picked% *}" "${picked#* }" >> "$settings"
    if out="$("${compose[@]}" up --no-start --no-deps --no-build web mailpit postgres 2>&1)"; then
      printf 'networks: frontend %s, data %s (pool %s)\n' "${picked% *}" "${picked#* }" "$pool"
      return 0
    fi
    printf '%s\n' "$out" >&2
    grep -Eq 'Pool overlaps|invalid pool request|fully subnetted' <<< "$out" || return 1
    "${compose[@]}" down --remove-orphans >/dev/null 2>&1 || true
  done
  echo 'No free subnet in E2E_SUBNET_POOLS after six tries; set E2E_SUBNET_POOLS to ranges that no network uses' >&2
  return 1
}
