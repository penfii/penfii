#!/usr/bin/env bash
# usage: hub-limit.sh LOG_DIR
# Says so when a job's log shows Docker Hub's download limit: the failure is then not the code's. It decides nothing and
# retries nothing (local.sh calls it after the jobs).
jobs="$(cd "${1:?log directory}" && grep -il toomanyrequests -- *.log 2>/dev/null | sed 's/\.log$//' | tr '\n' ' ')"
[ -z "$jobs" ] || cat >&2 <<NOTE

Docker Hub refused a download ("toomanyrequests") in: ${jobs% }
This is the anonymous download limit of this network, not a failure of the code. Check what is left, wait until the
limit allows it, then run the whole of make ci again (docs/development.md, "Docker Hub's download limit").
NOTE
