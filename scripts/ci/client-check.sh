#!/usr/bin/env bash
# The whole client quality gate (client/package.json `ci`): licences, generated API types, typecheck, lint, knip
# (normal and --production), unit tests, production build and bundle budget, after a clean `npm ci`.
source "$(dirname "$0")/common.sh"
with_node 'npm ci --no-audit --no-fund && npm run ci'
