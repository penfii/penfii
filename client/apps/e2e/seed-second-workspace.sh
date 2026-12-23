#!/usr/bin/env bash
# Makes the account and the second Workspace that tests/second-workspace-links.spec.ts uses, on the disposable stack of
# run.sh only. A release server creates just the first Workspace of an instance (`bootstrap`; POST /v1/workspaces answers
# workspace_creation_closed), so the second one is written to this throwaway database: the rows the server's own
# insert_owned_workspace writes. Never run it against a stack that holds real data.
# usage: E2E_WORKSPACE_ID=<first> seed-second-workspace.sh --fresh <compose command...>
set -euo pipefail
seed_dir="$(cd "$(dirname "$0")" && pwd)"
cd "$seed_dir/../../../docker"

[[ ${1:-} == --fresh ]] || { echo 'seed-second-workspace.sh only seeds the fresh stack of run.sh' >&2; exit 2; }
: "${E2E_WORKSPACE_ID:?set E2E_WORKSPACE_ID to the first Workspace}"
EMAIL='e2e-two@example.test'
PASSWORD="${E2E_PASSWORD_A:-${E2E_PASSWORD:-E2E-Pass-2026-local-only}}"
# shellcheck source=client/apps/e2e/seed-common.sh
source "$seed_dir/seed-common.sh"
compose=("${@:2}")
setup_seed "$@"
add_fixture "$EMAIL" 'E2E Two' "$E2E_WORKSPACE_ID" MEMBER

"${compose[@]}" exec -T postgres psql -X -q -U penfii -d penfii -v ON_ERROR_STOP=1 -v email="$EMAIL" <<'SQL'
BEGIN;
INSERT INTO penfii.workspaces (id, name, time_zone) VALUES (gen_random_uuid(), 'E2E Second', 'UTC') RETURNING id AS workspace \gset
INSERT INTO penfii.workspace_members (workspace_id, user_id, role, state)
  SELECT :'workspace', id, 'OWNER', 'ACTIVE' FROM penfii.users WHERE email = :'email';
INSERT INTO penfii.workspace_auth_state (workspace_id) VALUES (:'workspace');
INSERT INTO penfii.workspace_graph_state (workspace_id) VALUES (:'workspace');
COMMIT;
SQL
echo 'second Workspace: E2E Second'
