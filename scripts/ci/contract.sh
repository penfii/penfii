#!/usr/bin/env bash
# The client's copy of the API description equals server/api/openapi.json. Fix: `npm run contract:sync` in client/.
source "$(dirname "$0")/common.sh"
if [[ "$(node --version 2>/dev/null)" == "v$NODE_VERSION" ]]; then
  node client/scripts/sync-openapi.mjs --check
else
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT":/w -w /w "$NODE_IMAGE" node client/scripts/sync-openapi.mjs --check
fi
