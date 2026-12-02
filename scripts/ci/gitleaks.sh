#!/usr/bin/env bash
# Secrets in the whole history of the checkout (CI checks out with fetch-depth 0; `make ci` clones the full history).
source "$(dirname "$0")/common.sh"
if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
  echo "gitleaks needs the whole history: this checkout is shallow" >&2
  exit 1
fi
echo "commits in history: $(git rev-list --count --all)"
docker run --rm -v "$ROOT:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 detect --source /repo --redact --no-banner --verbose
