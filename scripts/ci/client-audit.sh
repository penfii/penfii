#!/usr/bin/env bash
# Known vulnerabilities in the packages that ship to the browser (needs the network).
source "$(dirname "$0")/common.sh"
with_node 'npm audit --omit=dev'
