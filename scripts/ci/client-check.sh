#!/usr/bin/env bash
# The whole client quality gate (client/package.json `ci`): licences, generated API types, typecheck, lint, knip
# (normal and --production), unit tests (in a shuffled order seeded by the commit), production build and bundle budget, after a clean `npm ci`.
source "$(dirname "$0")/common.sh"
# The unit tests run in an order shuffled by a seed from the commit (client/scripts/unit-tests-ci.mjs); it is read here, on
# the host, because the Node container has no git.
seed=$((16#$(git -C "$ROOT" rev-parse HEAD | cut -c1-8)))
with_node "npm ci --no-audit --no-fund && PENFII_UNIT_TEST_SEED=$seed npm run ci"
