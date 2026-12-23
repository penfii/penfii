#!/usr/bin/env bash
# usage: server-test-proofs.sh DIR
# DIR holds integration-proof-<commit>-1 and -2 (one per shard). Fails unless both shards listed the same tests and
# together ran every test exactly once, and checked the answers of as many API operations as the floor asks.
source "$(dirname "$0")/common.sh"
dir="${1:?proof directory}"
export LC_ALL=C
first="$dir/integration-proof-$COMMIT-1"
second="$dir/integration-proof-$COMMIT-2"
cmp "$first/all.txt" "$second/all.txt"
test -s "$first/selected.txt"
test -s "$second/selected.txt"
cat "$first/selected.txt" "$second/selected.txt" | sort | diff -u "$first/all.txt" -
echo "shards: $(wc -l < "$first/all.txt") tests, each run once"
"$(dirname "$0")/../../server/scripts/contract-coverage.sh" "$first/operations.txt" "$second/operations.txt"
