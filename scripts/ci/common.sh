# Sourced by the job scripts in scripts/ci/. Each job script is the whole of one job of .github/workflows/ci.yml:
# the workflow only checks out, installs the toolchain and caches, then runs the script; `make ci` runs the same scripts
# on a clean clone of the commit (scripts/ci/local.sh).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
# The commit being checked (CI: github.sha; local: the clone's HEAD).
COMMIT="${COMMIT:-$(git rev-parse HEAD)}"
export COMMIT
# Node of the web image and of CI; a job that needs Node uses the local one only when it is exactly this version.
NODE_VERSION=22.24.0
NODE_IMAGE="node:$NODE_VERSION-bookworm-slim"

# Runs a shell command in client/ with Node $NODE_VERSION: the local Node when it is that version (CI's setup-node),
# otherwise the same version's image with the whole checkout mounted and client/ as the working directory, as on
# GitHub (client tests read shared files outside client/, such as contracts/markdown-fixtures).
with_node() {
  if [[ "$(node --version 2>/dev/null)" == "v$NODE_VERSION" ]]; then
    (cd client && sh -c "$1")
  else
    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=true -v "$ROOT":/w -w /w/client \
      ${NPM_CACHE:+-v "$NPM_CACHE":/tmp/.npm} "$NODE_IMAGE" sh -c "$1"
  fi
}

# The Rust toolchain of server/rust-toolchain.toml (a no-op once installed).
rust_toolchain() { (cd server && rustup toolchain install >/dev/null); }
