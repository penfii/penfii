#!/usr/bin/env bash
# Advisories (RustSec, needs the network), licences, banned and unknown sources, from server/deny.toml.
source "$(dirname "$0")/common.sh"
make -C server tools TOOLS=cargo-deny
make -C server deny
