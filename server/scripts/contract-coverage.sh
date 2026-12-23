#!/usr/bin/env bash
# usage: contract-coverage.sh FILE...
# FILE... are the operation lists the whole integration suite wrote (tests/integration/common/contract.rs), of every
# shard of it. Fails when fewer distinct operations had an answer checked against openapi.json than the floor.
# A count below the floor means a test that reached an operation is gone or no longer gets an answer of success.
# Raise the floor when the count rises.
set -euo pipefail
floor="$(cat "$(dirname "$0")/../tests/integration/contract-operations.floor")"
count="$(sort -u "$@" | wc -l)"
echo "contract: $count operations had an answer checked against openapi.json (floor $floor)"
if ((count < floor)); then
  echo "contract: $((floor - count)) operations fewer than the floor" >&2
  exit 1
fi
