#!/usr/bin/env bash
# usage: docker.sh BUNDLE_DIR
# docker/compose.yaml is valid with docker/.env.example; the core-api, web and OpenSearch images build from this checkout
# (pulling fresh bases); the release ZIP's compose.yaml is valid and matches, and the ZIP builds to the same bytes twice;
# the release E2E record refuses another tree, a partial set and a failure (test_e2e_release.py); PostgreSQL is not
# reported healthy while only the image's temporary init server is up (test-postgres-health.sh); the E2E launcher picks
# small subnets for its networks and picks again when one is taken (client/apps/e2e/test-networks.sh).
# The three built images are saved to BUNDLE_DIR for supply-chain.sh. SECURITY_REFRESH busts the cached
# security-update layer (CI: the run id); docker/release/build-images.sh does the same for a release.
source "$(dirname "$0")/common.sh"
bundle="${1:?image bundle directory}"
refresh="${SECURITY_REFRESH:-local-$(date -u +%Y%m%d)}"
docker/release/test-rehearsal.sh
docker/release/test-backup-run.sh
docker compose --env-file docker/.env.example -f docker/compose.yaml config --quiet
docker compose --env-file docker/.env.example -f docker/compose.yaml -f docker/compose.ci.yaml \
  build --pull --build-arg "PENFII_SECURITY_REFRESH=$refresh"
docker compose --env-file docker/.env.example -f docker/install/compose.yaml config --quiet
docker/release/check-install-compose.py
scripts/ci/check-workflows.py
scripts/ci/test-hub-limit.sh
python3 -I scripts/ci/test_e2e_release.py
docker/scripts/test-postgres-health.sh
client/apps/e2e/test-networks.sh
zips="$(mktemp -d)"
trap 'rm -rf "$zips"' EXIT
docker/release/package.sh 0.0.0 "$zips/zip1"
docker/release/package.sh 0.0.0 "$zips/zip2"
cmp "$zips/zip1/penfii-v0.0.0-docker.zip" "$zips/zip2/penfii-v0.0.0-docker.zip"
docker/scripts/ci-images.sh save "$bundle"
