#!/usr/bin/env bash
# Builds (and with PUSH=1 publishes) the three official images from a SOURCE CHECKOUT OF A RELEASE TAG.
#
#   docker/release/build-images.sh VERSION SRC [IMAGE...]
#
# VERSION is X.Y.Z (no v), SRC the checkout of tag vVERSION (the script itself may come from a newer checkout:
# the images contain only what SRC holds, never the release tooling). IMAGE is any of core-api, web, opensearch
# (default: all three). Settings (environment):
#   IMAGE_PREFIX  registry path (default ghcr.io/penfii)
#   PUSH          1 = push (needs a prior `docker login`), with a provenance and an SBOM attestation; anything
#                 else = build into the local Docker image store only, nothing is published
#   OUT           directory for digests.txt (name=sha256:...) and NAME.inputs.txt, default ./release-out
#   BUILDER       the buildx builder (docker-container driver), created when missing; default penfii-release
#   SECURITY_REFRESH  value of the PENFII_SECURITY_REFRESH build argument; default the UTC time of this run
# Every build takes the same security updates as CI's (scripts/ci/docker.sh): the bases are pulled again, and a new
# PENFII_SECURITY_REFRESH re-runs each Dockerfile's package-upgrade layer, so a cached layer never holds old packages.
# Each FROM image is resolved to its digest once, before the build, and the build is pinned to that digest
# (--build-context), so NAME.inputs.txt says exactly which bases went in. A tag of a base can move: building the same
# source again later gives other bases and other bytes; the recorded digests and the provenance say which.
# Tags are immutable: when IMAGE_PREFIX/NAME:VERSION already exists in the registry, it is NOT built or pushed
# again. It must carry this SOURCE's commit in org.opencontainers.image.revision or the script fails, so a re-run
# can never replace a published image with one built from another source. Only the version tag is pushed
# (no `latest`). Platform: linux/amd64 only.
set -euo pipefail
[ "$#" -ge 2 ] || { sed -n '2,23p' "$0"; exit 2; }
VERSION="$1"; SRC="$(cd "$2" && pwd)"; shift 2
IMAGES=("$@"); [ "${#IMAGES[@]}" -gt 0 ] || IMAGES=(core-api web opensearch)
PREFIX="${IMAGE_PREFIX:-ghcr.io/penfii}"; OUT="${OUT:-release-out}"; PUSH="${PUSH:-0}"
BUILDER="${BUILDER:-penfii-release}"; REFRESH="${SECURITY_REFRESH:-$(date -u +%Y%m%dT%H%M%SZ)}"
TAG="v$VERSION"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: VERSION must be X.Y.Z" >&2; exit 2; }
SHA="$(git -C "$SRC" rev-parse "refs/tags/$TAG^{commit}")" || { echo "error: $SRC has no tag $TAG" >&2; exit 1; }
[ "$(git -C "$SRC" rev-parse HEAD)" = "$SHA" ] || { echo "error: $SRC is not checked out at $TAG ($SHA)" >&2; exit 1; }
[ -z "$(git -C "$SRC" status --porcelain)" ] || { echo "error: $SRC has local changes" >&2; exit 1; }
mkdir -p "$OUT"; : > "$OUT/digests.txt"
CREATED="$(git -C "$SRC" log -1 --format=%cI "$SHA")"   # the commit's own date: no wall-clock in the labels

if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
  docker buildx create --name "$BUILDER" --driver docker-container --driver-opt network=host >/dev/null
fi

# The images a Dockerfile builds FROM (stage names excluded), one per line.
bases() {
  awk 'toupper($1) == "FROM" { i = 2; while ($i ~ /^--/) i++; img = $i; if (!(img in stage)) print img
                               if (toupper($(i+1)) == "AS") stage[$(i+2)] = 1 }' "$1" | awk '!seen[$0]++'
}

record_caddy_modules() {
  local image="$1"
  printf 'caddy-module-report %s\n' "$image" >> "$inputs"
  docker run --rm --network none --cap-drop ALL --read-only --platform linux/amd64 --entrypoint cat \
    "$image" /usr/share/doc/penfii/caddy-modules.txt >> "$inputs"
}

for name in "${IMAGES[@]}"; do
  case "$name" in
    core-api) file="$SRC/docker/server/Dockerfile"; ctx="$SRC"; desc="Penfii server (core-api) and operator CLI (admin-cli)";;
    web)      file="$SRC/docker/web/Dockerfile";    ctx="$SRC"; desc="Penfii web app served by Caddy";;
    opensearch) file="$SRC/docker/opensearch/Dockerfile"; ctx="$SRC/docker/opensearch"; desc="OpenSearch with the nori Korean analyzer for Penfii";;
    *) echo "error: unknown image $name" >&2; exit 2;;
  esac
  ref="$PREFIX/$name:$VERSION"
  inputs="$OUT/$name.inputs.txt"
  if [ "$PUSH" = 1 ] && docker buildx imagetools inspect "$ref" >/dev/null 2>&1; then
    have="$(docker buildx imagetools inspect "$ref" --format '{{json .Image}}' 2>/dev/null \
      | python3 -I -c 'import json,sys
d=json.load(sys.stdin)
d=d.get("linux/amd64", d) if isinstance(d, dict) and "config" not in d else d
print((d.get("config") or {}).get("Labels", {}).get("org.opencontainers.image.revision",""))' || true)"
    [ "$have" = "$SHA" ] || { echo "error: $ref already exists with revision '${have:-unknown}', not $SHA; refusing to replace it" >&2; exit 1; }
    echo "== $ref exists with revision $SHA: kept, not rebuilt"
    digest="$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}')"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "error: cannot resolve $ref" >&2; exit 1; }
    echo "$name=$digest" >> "$OUT/digests.txt"
    if [ "$name" = web ] && grep -q '/usr/share/doc/penfii/caddy-modules.txt' "$file"; then
      printf 'source %s %s\n' "$SHA" "$TAG" > "$inputs"
      record_caddy_modules "${ref%:*}@$digest"
    fi
    continue
  fi
  echo "== building $ref from $TAG ($SHA)"
  { echo "source $SHA $TAG"; echo "dockerfile ${file#"$SRC"/} sha256:$(sha256sum "$file" | cut -d' ' -f1)"
    echo "security-refresh $REFRESH"; echo "builder $BUILDER"; } > "$inputs"
  pins=()
  while IFS= read -r base; do
    case "$base" in *@sha256:*) echo "base $base $base" >> "$inputs"; continue;; esac
    digest="$(docker buildx imagetools inspect "$base" --format '{{.Manifest.Digest}}')"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "error: cannot resolve the base $base" >&2; exit 1; }
    echo "base $base ${base%%@*}@$digest" >> "$inputs"
    pins+=(--build-context "$base=docker-image://$base@$digest")
  done < <(bases "$file")
  cat "$inputs"
  args=(buildx build --builder "$BUILDER" --platform linux/amd64 -f "$file" --tag "$ref" --pull
    --build-arg "PENFII_SECURITY_REFRESH=$REFRESH" "${pins[@]}"
    --label "org.opencontainers.image.title=penfii-$name" --label "org.opencontainers.image.description=$desc"
    --label "org.opencontainers.image.version=$VERSION" --label "org.opencontainers.image.revision=$SHA"
    --label "org.opencontainers.image.source=https://github.com/penfii/penfii" --label "org.opencontainers.image.url=https://github.com/penfii/penfii"
    --label "org.opencontainers.image.documentation=https://github.com/penfii/penfii/tree/$TAG/docs"
    --label "org.opencontainers.image.licenses=GPL-3.0-only" --label "org.opencontainers.image.created=$CREATED"
    --label "org.opencontainers.image.ref.name=$TAG"
    --metadata-file "$OUT/$name.metadata.json")
  if [ "$PUSH" = 1 ]; then args+=(--push --provenance=mode=max --sbom=true); else args+=(--load); fi
  docker "${args[@]}" "$ctx"
  if [ "$PUSH" = 1 ]; then
    digest="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["containerimage.digest"])' "$OUT/$name.metadata.json")"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "error: missing registry digest for $ref" >&2; exit 1; }
    echo "$name=$digest" >> "$OUT/digests.txt"
    image="${ref%:*}@$digest"
  else
    image="$(docker image inspect --format '{{.Id}}' "$ref")"
    echo "$name=$image" >> "$OUT/digests.txt"
  fi
  if [ "$name" = web ] && grep -q '/usr/share/doc/penfii/caddy-modules.txt' "$file"; then
    record_caddy_modules "$image"
  fi
done
cat "$OUT/digests.txt"
