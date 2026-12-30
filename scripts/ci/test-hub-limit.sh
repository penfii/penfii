#!/usr/bin/env bash
# usage: test-hub-limit.sh    (docker.sh runs it)
# hub-limit.sh names the jobs whose log shows Docker Hub's limit, and says nothing about other failures.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT
echo 'error: could not compile' > "$logs/server-quick.log"
[ -z "$("$here/hub-limit.sh" "$logs" 2>&1)" ] || { echo "FAIL: a limit was reported without one" >&2; exit 1; }
echo 'ERROR: failed to copy: httpReadSeeker: failed open: unexpected status code 429 Too Many Requests
toomanyrequests: You have reached your unauthenticated pull rate limit.' > "$logs/docker.log"
said="$("$here/hub-limit.sh" "$logs" 2>&1)"
grep -q '"toomanyrequests") in: docker$' <<< "$said" || { echo "FAIL: $said" >&2; exit 1; }
echo "ok: Docker Hub's download limit is named"
