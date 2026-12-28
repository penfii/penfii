FROM node:22.24.0-bookworm-slim AS build
WORKDIR /src
COPY client/package.json client/package-lock.json client/tsconfig.base.json ./
COPY client/apps/web/package.json ./apps/web/
COPY client/packages/api-client/package.json ./packages/api-client/
COPY client/packages/client/package.json ./packages/client/
COPY client/packages/contracts/package.json ./packages/contracts/
RUN npm ci
COPY client/apps ./apps
COPY client/packages ./packages
RUN npm run build

# Caddy is built here, not taken from the caddy image: its release (2.11.9) is compiled with Go 1.27.3 and bundles
# golang.org/x/net v0.60.0 and klauspost/compress v1.20.1, which Grype reports (Go standard library and x/net fixed in
# Go 1.27.5 / x/net v0.64.0, compress fixed in v1.20.2). It also bundles OpenTelemetry 1.46.0, with findings fixed
# in 1.47.0, and `go-jose/v3` (GHSA-mgcc-cww5-fp2q, no fixed v3) through `smallstep/certificates`; from
# v0.31.0 that module no longer uses it, and it needs `x/net` v0.65.0. The pins below are the lowest versions without those findings;
# Caddy itself stays at the tag in CADDY_VERSION and the same standard modules (what `caddy:2.11.9-alpine` ships).
# Raise a pin when a scan reports a newer fix; drop the `go get` pins when a Caddy release carries them.
FROM golang:1.27.5-alpine AS caddy-build
ARG CADDY_VERSION=2.11.9
WORKDIR /build
RUN printf '%s\n' 'package main' '' 'import (' \
      '	caddycmd "github.com/caddyserver/caddy/v2/cmd"' \
      '	_ "github.com/caddyserver/caddy/v2/modules/standard"' ')' '' 'func main() { caddycmd.Main() }' > main.go \
    && go mod init penfii/caddy \
    && go get "github.com/caddyserver/caddy/v2@v${CADDY_VERSION}" golang.org/x/net@v0.65.0 github.com/smallstep/certificates@v0.31.0 github.com/klauspost/compress@v1.20.2 \
      go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/trace@v1.47.0 \
      go.opentelemetry.io/otel/sdk@v1.47.0 go.opentelemetry.io/otel/sdk/log@v1.47.0 \
    && go mod tidy \
    && go mod verify \
    && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X github.com/caddyserver/caddy/v2.CustomVersion=v${CADDY_VERSION}" -o /caddy . \
    && { sha256sum go.mod go.sum; go version -m /caddy; } > /caddy-modules.txt

FROM caddy:2.11.9-alpine
# The base's Alpine packages lag the repository of its own Alpine release between base releases (zlib, OpenSSL,
# BusyBox), so every installed package is upgraded in place from that release's repository; nothing is added and the
# Caddy tag stays the explicit pin. CI and the release build pass a new value for every run so cached package upgrades
# cannot go stale.
ARG PENFII_SECURITY_REFRESH
RUN apk upgrade --no-cache
# The base image gives its caddy binary the file capability to bind ports below 1024. The binary built above has none, and
# this container listens on 8080 as an unprivileged user.
COPY --from=caddy-build /caddy /usr/bin/caddy
COPY --from=caddy-build /caddy-modules.txt /usr/share/doc/penfii/caddy-modules.txt
COPY docker/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist /srv
# Not root: an unprivileged user, so the port is 8080, and Caddy's state directories point at /tmp (a tmpfs
# in the Compose file; the root file system is read-only).
ENV XDG_DATA_HOME=/tmp/caddy-data XDG_CONFIG_HOME=/tmp/caddy-config
USER 10001:10001
EXPOSE 8080
