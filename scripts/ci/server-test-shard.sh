#!/usr/bin/env bash
# usage: server-test-shard.sh INDEX PROOF_DIR
# One of the two shards of the whole server suite (server/scripts/integration-shard.sh), on PostgreSQL 17 and OpenSearch
# with nori in throwaway containers, 4 test threads as on a GitHub runner. PROOF_DIR receives all.txt and selected.txt
# for server-test-proofs.sh.
source "$(dirname "$0")/common.sh"
index="${1:?shard index (1 or 2)}"
proof="${2:?proof directory}"
rust_toolchain
if [[ "$index" == 1 ]]; then make -C server tools TOOLS=sqlx; fi
INTEGRATION_SHARD_COUNT=2 INTEGRATION_SHARD_INDEX="$index" RUST_TEST_THREADS="${RUST_TEST_THREADS:-4}" \
  INTEGRATION_SHARD_PROOF="$proof" make -C server integration
