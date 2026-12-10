FROM rust:1.100.1-bookworm AS build
WORKDIR /src/server
COPY server/Cargo.toml server/Cargo.lock server/rust-toolchain.toml ./
COPY server/apps ./apps
COPY server/crates ./crates
COPY server/vendor ./vendor
COPY server/.sqlx ./.sqlx
COPY database/migrations /src/database/migrations
ENV SQLX_OFFLINE=true
RUN cargo build --release --locked -p core-api -p admin-cli

FROM debian:trixie-slim
# Security updates published after the base image was built (glibc, zlib, ...) are taken at build time.
# CI and the release build pass a new value for every run so cached package upgrades cannot go stale.
# The binaries link only glibc and libgcc_s; TLS is rustls with the system's roots (ca-certificates). The image needs
# no package manager at run time (read-only, not root), so apt and what only apt uses (libstdc++, sqv, seccomp, the
# archive keys) are purged after the upgrade, and so is mount, which nothing uses. dpkg removes them properly (its
# database still lists exactly what is installed) and refuses if anything left depends on them. Essential packages
# (bash for the health check, util-linux, perl-base, ...) and login (protected) stay.
ARG PENFII_SECURITY_REFRESH
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && dpkg --purge apt libapt-pkg7.0 libstdc++6 sqv libseccomp2 debian-archive-keyring mount
COPY --from=build /src/server/target/release/core-api /usr/local/bin/core-api
COPY --from=build /src/server/target/release/admin-cli /usr/local/bin/admin-cli
# Not root. The server writes nothing to its file system (the Compose file makes it read-only).
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin penfii
USER 10001:10001
EXPOSE 8080
CMD ["core-api"]
