#!/usr/bin/env bash
# Software bill of materials (SBOM) and a container vulnerability report for this checkout. CI runs the
# same two commands in .github/workflows/ci.yml and .forgejo/workflows/ci.yml (job `supply-chain`); run them
# here to see what CI sees.
#
#   docker/scripts/supply-chain.sh sbom OUTDIR   CycloneDX JSON SBOMs of the source tree (Cargo.lock,
#                                                package-lock.json) and of the three images, each stamped with
#                                                the commit (and tag, when there is one) and the image id,
#                                                then checked against the CycloneDX schema. Fails when an SBOM
#                                                is missing, invalid or not stamped.
#   docker/scripts/supply-chain.sh scan OUTDIR   a vulnerability scan (Grype) of every image docker/install/compose.yaml
#                                                runs: the three built here and the external ones (PostgreSQL, the
#                                                object store), pulled for linux/amd64. One database for all of them,
#                                                fetched once. Writes per image NAME.grype.json (the raw report),
#                                                NAME.grype.txt and NAME.image.json, and scan-manifest.json (each
#                                                image's id, registry digest, platform, Grype version, database time,
#                                                status) and scan-summary.txt. Findings never fail it; a scan that
#                                                did not happen or cannot be trusted does: an image not scanned or
#                                                scanned twice, no database, a scanner error, a missing or broken
#                                                report, a report of another image or platform. The findings are
#                                                judged afterwards by docker/scripts/scan-report.py policy.
#
# The images are the ones `docker compose -f docker/compose.yaml build` makes (IMAGE_CORE_API, IMAGE_WEB,
# IMAGE_OPENSEARCH; default penfii-core-api:local, penfii-web:local, penfii-opensearch:local); build them first. The
# external images are the ones in docker/install/compose.yaml (IMAGE_POSTGRES, IMAGE_SILO override them, e.g. with a
# recorded digest). Needs Docker and python3; the tools run from pinned images. OUTDIR is created. Settings: COMMIT
# (default: git HEAD), TAG (default: the tag on HEAD, or none), GRYPE_DB_VOLUME (a Docker volume holding a Grype
# database to use as it is, without fetching one: to scan two sets of images with the same database), INSTALL_COMPOSE
# (another install Compose file to take the images from: the release scans the one its ZIP ships).
#
# What this does NOT cover: images built by anything else (for example another pipeline that builds for a
# deployment); the Rust crates are listed from Cargo.lock in the source SBOM, not read from the binary.
set -euo pipefail

SYFT_IMAGE="ghcr.io/anchore/syft:v1.57.2"
GRYPE_IMAGE="ghcr.io/anchore/grype:v0.122.1"
CDX_IMAGE="cyclonedx/cyclonedx-cli:0.33.1"
PYTHON_IMAGE="python:3.13.18-slim"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# REPO: the source tree to describe (default: this checkout). The release workflow points it at the release tag's
# checkout while the script itself comes from the tooling checkout.
REPO="${REPO:-$(cd "$HERE/.." && pwd)}"
# INSTALL_COMPOSE: the install Compose file whose images are scanned (default: REPO's). The release points it at the
# tooling's docker/install/compose.yaml, the one docker/release/package.sh puts in the ZIP.
INSTALL_COMPOSE="${INSTALL_COMPOSE:-$REPO/docker/install/compose.yaml}"
IMAGE_CORE_API="${IMAGE_CORE_API:-penfii-core-api:local}"
IMAGE_WEB="${IMAGE_WEB:-penfii-web:local}"
IMAGE_OPENSEARCH="${IMAGE_OPENSEARCH:-penfii-opensearch:local}"
COMMIT="${COMMIT:-$(git -C "$REPO" rev-parse HEAD)}"
TAG="${TAG:-$(git -C "$REPO" describe --tags --exact-match HEAD 2>/dev/null || true)}"

# The tools run as root (they need the Docker socket); hand the files back to the caller.
own() { docker run --rm -v "$OUT":/out "$PYTHON_IMAGE" chown -R "$(id -u):$(id -g)" /out >/dev/null 2>&1 || true; }
die() { echo "error: $*" >&2; exit 1; }
[ "$#" -eq 2 ] || { sed -n '2,32p' "$0"; exit 2; }
MODE="$1"
mkdir -p "$2"
OUT="$(cd "$2" && pwd)"
trap own EXIT

# stamp FILE NAME VALUE... : adds properties to the SBOM's metadata (the tool reads and writes only OUT).
stamp() {
  local file="$1"; shift
  docker run --rm -v "$OUT":/out "$PYTHON_IMAGE" python -I -c '
import json, sys
path = "/out/" + sys.argv[1]
bom = json.load(open(path))
props = bom.setdefault("metadata", {}).setdefault("properties", [])
args = sys.argv[2:]
for name, value in zip(args[::2], args[1::2]):
    props.append({"name": name, "value": value})
json.dump(bom, open(path, "w"), indent=1)
' "$file" "$@"
}

sbom_one() { # FILE NAME SYFT-SOURCE [IMAGE]
  local file="$1" name="$2" source="$3" image="${4:-}" id="" extra=()
  local run=(docker run --rm -v "$OUT":/out)
  if [ -n "$image" ]; then
    docker image inspect "$image" >/dev/null 2>&1 || die "image $image does not exist: build it first (docker compose -f docker/compose.yaml build)"
    id="$(docker image inspect --format '{{.Id}}' "$image")"
    run+=(-v /var/run/docker.sock:/var/run/docker.sock)
    extra=(penfii:image "$image" penfii:image-id "$id")
  else
    run+=(-v "$REPO":/src:ro)
  fi
  "${run[@]}" "$SYFT_IMAGE" "$source" -q --source-name "$name" --source-version "$COMMIT" \
    -o "cyclonedx-json=/out/$file"
  [ -s "$OUT/$file" ] || die "$file was not written"
  stamp "$file" penfii:commit "$COMMIT" penfii:tag "${TAG:-none}" "${extra[@]}"
  docker run --rm -v "$OUT":/in:ro "$CDX_IMAGE" validate --input-file "/in/$file" --input-format json --fail-on-errors >/dev/null \
    || die "$file is not a valid CycloneDX document"
  # The commit must really be in the file, and (images) the id of the image that was described.
  grep -q "\"$COMMIT\"" "$OUT/$file" || die "$file does not carry the commit"
  [ -z "$id" ] || grep -q "$id" "$OUT/$file" || die "$file does not carry the image id"
  echo "   $file: $(grep -c '"bom-ref"' "$OUT/$file") entries, commit ${COMMIT:0:12}${TAG:+, tag $TAG}${id:+, image ${id:0:19}}"
}

cmd_sbom() {
  echo "== SBOM (CycloneDX) for commit $COMMIT${TAG:+ (tag $TAG)}"
  sbom_one source.cdx.json penfii "dir:/src"
  sbom_one core-api.cdx.json penfii-core-api "docker:$IMAGE_CORE_API" "$IMAGE_CORE_API"
  sbom_one web.cdx.json penfii-web "docker:$IMAGE_WEB" "$IMAGE_WEB"
  sbom_one opensearch.cdx.json penfii-opensearch "docker:$IMAGE_OPENSEARCH" "$IMAGE_OPENSEARCH"
  {
    echo "commit $COMMIT"
    echo "tag ${TAG:-none}"
    echo "created $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "syft $SYFT_IMAGE"
    echo "cyclonedx-cli $CDX_IMAGE"
    echo "image_core_api $IMAGE_CORE_API $(docker image inspect --format '{{.Id}}' "$IMAGE_CORE_API")"
    echo "image_web $IMAGE_WEB $(docker image inspect --format '{{.Id}}' "$IMAGE_WEB")"
    echo "image_opensearch $IMAGE_OPENSEARCH $(docker image inspect --format '{{.Id}}' "$IMAGE_OPENSEARCH")"
  } > "$OUT/sbom-manifest.txt"
  echo "== OK: $OUT"
}

cmd_scan() {
  local report="$HERE/scripts/scan-report.py" name kind ref var db="${GRYPE_DB_VOLUME:-}"
  # A reused OUTDIR keeps nothing of an earlier scan (a report of an image no longer scanned would reach `diff`); the
  # files of other steps (SBOMs, policy) stay.
  rm -f "$OUT"/*.grype.json "$OUT"/*.grype.txt "$OUT"/*.grype.log "$OUT"/*.grype.exit "$OUT"/*.image.json \
    "$OUT"/targets.txt "$OUT"/expected.txt "$OUT"/grype-db.json "$OUT"/grype-db.log "$OUT"/scan-manifest.json \
    "$OUT"/scan-summary.txt
  # What to scan: every image the install Compose file names (its own images as built here, IMAGE_<NAME> for each).
  python3 -I "$report" expected --root "$REPO" --install "$INSTALL_COMPOSE" > "$OUT/expected.txt" || die "cannot list the images of $INSTALL_COMPOSE"
  : > "$OUT/targets.txt"
  while read -r name kind ref; do
    echo "expected $name $kind $ref" >> "$OUT/targets.txt"
    var="IMAGE_$(echo "$name" | tr 'a-z-' 'A-Z_')"
    if [ "$kind" = built ]; then
      if [ -n "${!var:-}" ]; then echo "$name $kind ${!var}" >> "$OUT/targets.txt"; fi
    else
      echo "$name $kind ${!var:-$ref}" >> "$OUT/targets.txt"
    fi
  done < "$OUT/expected.txt"
  rm -f "$OUT/expected.txt"
  # One database for every image, fetched once (or the given volume as it is), so the reports are comparable.
  if [ -z "$db" ]; then
    db="penfii-grype-db-$$-$RANDOM"; OWN_DB="$db"
    trap 'docker volume rm -f "$OWN_DB" >/dev/null 2>&1; own' EXIT
    docker volume create "$db" >/dev/null
    docker run --rm -v "$db":/db -e GRYPE_DB_CACHE_DIR=/db "$GRYPE_IMAGE" db update -q >"$OUT/grype-db.log" 2>&1 \
      || echo "   the vulnerability database could not be fetched (see grype-db.log)"
  fi
  docker run --rm -v "$db":/db -e GRYPE_DB_CACHE_DIR=/db -e GRYPE_DB_AUTO_UPDATE=false "$GRYPE_IMAGE" db status -o json \
    >"$OUT/grype-db.json" 2>>"$OUT/grype-db.log" || rm -f "$OUT/grype-db.json"
  while read -r name kind ref; do
    [ "$name" != expected ] || continue
    # External images, and any image given by digest (a rescan of a release), come from their registry.
    if [ "$kind" = external ] || [[ "$ref" == *@sha256:* ]]; then
      docker pull -q --platform linux/amd64 "$ref" >"$OUT/$name.grype.log" 2>&1 || { echo 1 > "$OUT/$name.grype.exit"; continue; }
    fi
    docker image inspect "$ref" >"$OUT/$name.image.json" 2>/dev/null || { rm -f "$OUT/$name.image.json"; echo 1 > "$OUT/$name.grype.exit"; continue; }
    set +e
    docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$OUT":/out -v "$db":/db -e GRYPE_DB_CACHE_DIR=/db \
      -e GRYPE_DB_AUTO_UPDATE=false "$GRYPE_IMAGE" "docker:$ref" -q \
      -o "json=/out/$name.grype.json" -o "table=/out/$name.grype.txt" >>"$OUT/$name.grype.log" 2>&1
    echo $? > "$OUT/$name.grype.exit"
    set -e
  done < "$OUT/targets.txt"
  own
  COMMIT="$COMMIT" TAG="$TAG" python3 -I "$report" verify "$OUT"
}

case "$MODE" in
  sbom) cmd_sbom;;
  scan) cmd_scan;;
  *) sed -n '2,32p' "$0"; exit 2;;
esac
