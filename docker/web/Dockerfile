FROM node:22.23.3-bookworm-slim AS build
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

FROM caddy:2.11.9-alpine
# The image gives the caddy binary the file capability to bind ports below 1024. It cannot start without that
# capability in the container's set, and this one listens on 8080 as an unprivileged user, so remove it.
# The base's Alpine packages lag the repository of its own Alpine release between base releases (zlib, OpenSSL,
# BusyBox), so every installed package is upgraded in place from that release's repository; nothing is added and the
# Caddy tag stays the explicit pin. Caddy's own Go modules are compiled into its binary: only a new Caddy tag changes them.
# CI and the release build pass a new value for every run so cached package upgrades cannot go stale.
ARG PENFII_SECURITY_REFRESH
RUN apk add --no-cache libcap-setcap && apk upgrade --no-cache \
    && setcap -r /usr/bin/caddy && apk del libcap-setcap
COPY docker/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist /srv
# Not root: an unprivileged user, so the port is 8080, and Caddy's state directories point at /tmp (a tmpfs
# in the Compose file; the root file system is read-only).
ENV XDG_DATA_HOME=/tmp/caddy-data XDG_CONFIG_HOME=/tmp/caddy-config
USER 10001:10001
EXPOSE 8080
