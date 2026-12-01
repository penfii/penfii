#!/usr/bin/env bash
# Makes the accounts tests/security-flows.spec.ts signs in as (two-step verification, e-mail change, removal and rejoin,
# password change), in an existing Workspace. Local and CI use only: the password is the public end-to-end test password.
# See docs/development.md for use with an existing disposable Compose project.
set -euo pipefail
seed_dir="$(cd "$(dirname "$0")" && pwd)"
cd "$seed_dir/../../../docker"

: "${E2E_WORKSPACE_ID:?set E2E_WORKSPACE_ID to the Workspace the accounts join (admin-cli workspace-list)}"
PASSWORD="${E2E_PASSWORD:-E2E-Pass-2026-local-only}"
# shellcheck source=client/apps/e2e/seed-common.sh
source "$seed_dir/seed-common.sh"
setup_seed "$@"

# Each browser needs its own e-mail change account to stay within the hourly account limit.
# Keep the original account available for external stacks that use an explicit override.
for account in e2e-mfa e2e-pwd e2e-chg e2e-chg-chromium e2e-chg-firefox e2e-chg-webkit; do
  add_fixture "$account@example.test" "E2E $account" "$E2E_WORKSPACE_ID" MEMBER
done
