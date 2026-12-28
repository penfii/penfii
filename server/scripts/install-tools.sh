#!/usr/bin/env bash
# Installs the pinned cargo-deny, cargo-shear and sqlx-cli. On x86_64/aarch64 Linux it
# takes the release binary and checks its SHA-256; elsewhere it builds the same version with
# `cargo install --locked`. Bump a version together with its checksums.
set -euo pipefail

DENY_VERSION=0.22.3
SHEAR_VERSION=1.14.1
SQLX_VERSION=0.8.6
BIN="${CARGO_HOME:-$HOME/.cargo}/bin"

has() { command -v "$1" >/dev/null && "$1" --version 2>/dev/null | grep -qwF "$2"; }

fetch() ( # name url sha256 path-in-archive
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/a.tar.gz" "$2"
  echo "$3  $tmp/a.tar.gz" | sha256sum -c --quiet
  tar -xzf "$tmp/a.tar.gz" -C "$tmp" "$4"
  install -D -m 0755 "$tmp/$4" "$BIN/$1"
)

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    arch=x86_64
    deny_sha=f035cdae94653ba549241b4ef9e442b35649e9f7f5c1ee462381571763a9ff8c
    shear_sha=7b4cec5ec12e22717670721ace1edbd97a65cb9e08864466d292a3009bb85d1a ;;
  Linux-aarch64)
    arch=aarch64
    deny_sha=7058ed596d0c395c793f8b9da2a5f9c1701bcf80988bead0e3774b30fc15b68d
    shear_sha=7b8c61cca4f2628cbc847ba4dfda37924b8dd2dba8ba19fe4107797f87e6b3ea ;;
  *) arch="" ;;
esac

install_cargo_deny() {
  if ! has cargo-deny "$DENY_VERSION"; then
    if [ -n "$arch" ]; then
      local name="cargo-deny-$DENY_VERSION-$arch-unknown-linux-musl"
      fetch cargo-deny "https://github.com/EmbarkStudios/cargo-deny/releases/download/$DENY_VERSION/$name.tar.gz" "$deny_sha" "$name/cargo-deny"
    else
      cargo install --locked "cargo-deny@$DENY_VERSION"
    fi
  fi
  cargo-deny --version
}

install_cargo_shear() {
  if ! has cargo-shear "$SHEAR_VERSION"; then
    if [ -n "$arch" ]; then
      fetch cargo-shear "https://github.com/Boshen/cargo-shear/releases/download/v$SHEAR_VERSION/cargo-shear-$arch-unknown-linux-musl.tar.gz" "$shear_sha" cargo-shear
    else
      cargo install --locked "cargo-shear@$SHEAR_VERSION"
    fi
  fi
  cargo-shear --version
}

install_sqlx() {
  # sqlx-cli is the same 0.8 line as the sqlx crate. --locked builds the published lockfile.
  # There is no upstream release binary with a checksum; the version pin is the contract.
  if ! has sqlx "$SQLX_VERSION"; then
    cargo install --locked sqlx-cli --version "$SQLX_VERSION" --no-default-features --features postgres,rustls
  fi
  sqlx --version
}

if (($# == 0)); then set -- cargo-deny cargo-shear sqlx; fi
for tool in "$@"; do
  case "$tool" in
    cargo-deny|cargo-shear|sqlx) ;;
    *) echo "unknown tool: $tool (expected cargo-deny, cargo-shear or sqlx)" >&2; exit 2 ;;
  esac
done
for tool in "$@"; do
  case "$tool" in
    cargo-deny) install_cargo_deny ;;
    cargo-shear) install_cargo_shear ;;
    sqlx) install_sqlx ;;
  esac
done
