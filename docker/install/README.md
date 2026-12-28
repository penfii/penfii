# Penfii @VERSION@ — Docker install

This ZIP installs Penfii with Docker Compose from the official images on the GitHub Container Registry
(`ghcr.io/penfii/core-api`, `ghcr.io/penfii/web`, `ghcr.io/penfii/opensearch`, tag `@VERSION@`). It needs no source
code, Rust or Node. The images are `linux/amd64` only; other platforms are not tested and not supported.

Penfii is an early (0.x) release: the API, the database schema and the settings can change between versions. Read
[Known limitations](https://github.com/penfii/penfii/blob/v@VERSION@/docs/known-limitations.md) first.

## What you need

- Docker with Compose v2 on a `linux/amd64` host, with access to `ghcr.io`.
- 4 GiB of memory or more for the whole stack (OpenSearch alone uses about 1.4 GiB).
- On Linux hosts, OpenSearch asks for `vm.max_map_count=262144` for production use.

## Check the download

```sh
sha256sum -c SHA256SUMS --ignore-missing    # SHA256SUMS is a file of the same release
unzip penfii-v@VERSION@-docker.zip
cd penfii
```

## Install

```sh
cp .env.example .env
```

Edit `.env`: replace every `CHANGE_ME` (the PostgreSQL password and the two database role passwords: letters and
digits only; the object storage key pairs: 8 or more characters, the app pair different from the root pair), and set
`PENFII_PUBLIC_URL` to the address people will open (default `http://localhost:8080`). Then:

```sh
docker compose pull
docker compose up -d
docker compose ps --all      # services healthy; db-setup and minio-setup exited with code 0
```

Create the first account and workspace (there is no sign-up page). The command asks for the password:

```sh
docker compose run --rm admin-cli bootstrap \
  --email owner@example.com --display-name Owner --workspace-name Penfii --time-zone Asia/Seoul
```

Open the address from `PENFII_PUBLIC_URL` and sign in. Before you let others in, read
[Network and TLS](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#network-and-tls): the
published port is bound to this machine only (`PENFII_HTTP_BIND=127.0.0.1`), and OpenSearch has no authentication,
so it stays on the internal network.

See [Verify the release signature](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#verify-the-release-signature) for the optional signature check. The [network guide](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#network-and-tls) covers opting in to a fixed data subnet on installs that include `compose.data-subnet.yaml`.

## Backup and restore rehearsal

Run the packaged scripts on the Linux Docker host with Bash, `flock` and `curl`.

```sh
mkdir -m 700 -p ~/penfii-backups
backup=~/penfii-backups/2026-12-07
scripts/backup.sh --pause "$backup"
scripts/restore-rehearsal.sh restore "$backup"
scripts/restore-rehearsal.sh verify  "$backup"
scripts/restore-rehearsal.sh down    "$backup"
```

`--pause` produces a consistent backup and records the SHA-256 of every object referenced by the database
snapshot. Use it before upgrades and for scheduled disaster-recovery backups. The outage covers the database
dump, reading and hashing each referenced object, archiving the volume and restarting the services. Larger
stores and more objects extend the pause. The restore rehearsal proves archive integrity by comparing the
restored hashes against the recorded hashes. `restore` also runs `ANALYZE` on the restored database: a dump carries no planner statistics.

`--online` keeps the app up and produces a best-effort backup. PostgreSQL and the file store can represent
different moments. The completion marker is authoritative. A completed best-effort backup writes
`BEST-EFFORT.sha256` and returns 2. A completed consistent backup writes `SHA256SUMS` and returns 0.

For a daily backup from a timer, `scripts/backup-run.sh PARENT_DIR` takes a verified `--pause` backup, writes an encrypted off-site copy and, only when you set `BACKUP_KEEP`, removes older runs. See [Schedule backups](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#schedule-backups) and [how long to keep backups](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#how-long-to-keep-backups).

Set `SOURCE_PROJECT` if you started the source with a different Compose project name, and `SOURCE_COMPOSE_FILES`
(absolute paths, separated by `:`) if you start it with more Compose files than `compose.yaml`. The rehearsal uses its
own project and opens on `http://127.0.0.1:18080`. If you copy the install by hand, keep `minio/setup.sh` readable
by the one-shot container (`chmod 644 minio/setup.sh` is sufficient) and keep `.env` private.
The backup holds clear-text data and secrets. Encrypt it before copying it elsewhere and keep the key separate.
[Backup scheduling and retention](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#backup)

## Restore or move

With the installation the backup came from stopped, in a new directory of the same or a newer release and without a `.env`:

```sh
scripts/restore.sh --source-stopped --erasures /path/to/erasures.jsonl [--public-url https://penfii.example.com] /path/to/backup
```

The list is what was erased for good ([how to export it](https://github.com/penfii/penfii/blob/v@VERSION@/docs/operations.md#keep-the-list-of-erasures)); it is erased again before the service starts. Without any list, say `--no-erasures`. Everybody signs in again afterwards, unless you say `--keep-sessions` (for a move with nothing written since the backup). It uses the backup's settings and refuses a project that already has data. What a new address changes:
[Restore or move to another host](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#restore-or-move-to-another-host).

## Upgrade

1. Take a consistent backup with `--pause` and rehearse the restore before upgrading. Run the commands above from the
   old install. For an older ZIP without these tools, run the backup from the new ZIP and set
   `SOURCE_ENV=/absolute/path/to/old/penfii/.env`. Going back requires the pre-upgrade backup of both stores.
2. Read the [changelog](https://github.com/penfii/penfii/blob/v@VERSION@/CHANGELOG.md) of every release you move across.
3. Unpack the new ZIP into a new directory, copy your `.env` into it and compare it with the new `.env.example`.
4. In the old directory run `docker compose down` (**without** `-v`: the volumes hold your data), then in the new one:

   ```sh
   docker compose pull
   docker compose up -d --wait --wait-timeout 900
   ```

   From v0.7.2 or earlier, the database image moves to Debian 13: `db-setup` rebuilds the indexes first, so the start
   takes longer, and the old core-api must be stopped ([From v0.7.2 to v0.8.0](https://github.com/penfii/penfii/blob/v@VERSION@/docs/self-hosting.md#from-v072-to-v080)).
   `db-setup` applies pending migrations before core-api starts. Both directories use the Compose project name
   `penfii`, so the data volumes (`penfii-pg`, `penfii-os`, `penfii-files`) carry over.

Upgrading an installation that was built from source with the repository's `docker/compose.yaml` works the same way:
keep its `docker/.env`, run `docker compose down` there, and start this directory instead.

## Operate

```sh
docker compose run --rm admin-cli <command>     # workspace-list, create-user, user-set-password, search-status, ...
docker compose logs -f core-api
docker compose down                             # stop; data volumes are kept
```

Documentation for this release: <https://github.com/penfii/penfii/tree/v@VERSION@/docs>. Images are tied to the
commit they were built from: `docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ghcr.io/penfii/core-api:@VERSION@`.

Penfii is licensed under GPL-3.0-only (`LICENSE`). Report security problems as described in
[SECURITY.md](https://github.com/penfii/penfii/blob/v@VERSION@/SECURITY.md).
