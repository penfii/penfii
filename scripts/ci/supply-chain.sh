#!/usr/bin/env bash
# usage: supply-chain.sh sbom BUNDLE_DIR OUTDIR | supply-chain.sh scan OUTDIR
# sbom: runs the tests of the scan tooling, loads the images docker.sh saved (refusing images of another commit or
#       changed ids) and writes the stamped, schema-checked CycloneDX SBOMs of the source and of the core-api, web and
#       OpenSearch images; fails on a missing, invalid or unstamped SBOM.
# scan: the Grype scan of the same images and of the external images of docker/install/compose.yaml, with one
#       database (OUTDIR/scan-summary.txt, scan-manifest.json, the raw reports), then the release policy's judgement
#       of the findings (policy.txt, policy.json; docker/scan-policy.toml). Fails when the scan is incomplete or cannot
#       be trusted (an image not scanned, no database, a broken report); findings fail it only under an enforced
#       policy. The workflow step is report-only (continue-on-error), so a failure shows without blocking the PR.
source "$(dirname "$0")/common.sh"
export IMAGE_CORE_API=penfii-ci-core-api:local IMAGE_WEB=penfii-ci-web:local IMAGE_OPENSEARCH=penfii-ci-opensearch:local
case "${1:-}" in
  sbom)
    python3 -I docker/scripts/test_scan_report.py
    python3 -I -m unittest discover -s scripts/perf
    python3 -I -m unittest discover -s tools/mcp-bench
    docker/scripts/ci-images.sh load "${2:?image bundle directory}"
    docker/scripts/supply-chain.sh sbom "${3:?output directory}"
    ;;
  scan)
    out="${2:?output directory}"
    docker/scripts/supply-chain.sh scan "$out"
    python3 -I docker/scripts/scan-report.py policy "$out" docker/scan-policy.toml
    ;;
  *) echo "usage: supply-chain.sh sbom BUNDLE_DIR OUTDIR | scan OUTDIR" >&2; exit 2 ;;
esac
