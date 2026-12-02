#!/usr/bin/env bash
# usage: supply-chain.sh sbom BUNDLE_DIR OUTDIR | supply-chain.sh scan OUTDIR
# sbom: loads the images docker.sh saved (refusing images of another commit or changed ids) and writes the stamped,
#       schema-checked CycloneDX SBOMs of the source and of the core-api and web images; fails on a missing, invalid or
#       unstamped SBOM.
# scan: the Grype vulnerability report of the same images into OUTDIR/vulnerability-summary.txt. It is a report:
#       findings do not fail it and an unreachable vulnerability database is written down as UNAVAILABLE.
source "$(dirname "$0")/common.sh"
export IMAGE_CORE_API=penfii-ci-core-api:local IMAGE_WEB=penfii-ci-web:local
case "${1:-}" in
  sbom)
    docker/scripts/ci-images.sh load "${2:?image bundle directory}"
    docker/scripts/supply-chain.sh sbom "${3:?output directory}"
    ;;
  scan)
    out="${2:?output directory}"
    docker/scripts/supply-chain.sh scan "$out" | tee "$out/vulnerability-summary.txt"
    ;;
  *) echo "usage: supply-chain.sh sbom BUNDLE_DIR OUTDIR | scan OUTDIR" >&2; exit 2 ;;
esac
