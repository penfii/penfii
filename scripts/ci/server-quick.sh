#!/usr/bin/env bash
# rustfmt, clippy with warnings as errors, the licence check, unused dependencies and the notices file.
source "$(dirname "$0")/common.sh"
rust_toolchain
make -C server tools TOOLS="cargo-deny cargo-shear"
make -C server quick
