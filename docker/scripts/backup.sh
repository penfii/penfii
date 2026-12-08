#!/usr/bin/env bash
# Usage: scripts/backup.sh [--online|--pause] DIR
exec "$(dirname "${BASH_SOURCE[0]}")/restore-rehearsal.sh" backup "$@"
