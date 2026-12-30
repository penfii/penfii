# Self-hosting

Docker Compose is the supported way to run Penfii. It starts PostgreSQL, OpenSearch (with the Korean analyzer), MinIO (S3-compatible file storage), the server (`core-api`) and the web app. There are two ways to get it: the **release ZIP** (prebuilt images from `ghcr.io/penfii`, nothing to build; [below](#install-from-the-release-zip)) or `docker/compose.yaml` in a clone of this repository, which builds the images from source ([Install](#install)).

Penfii is at v0.9.0, an early release: read [Known limitations](known-limitations.md) first.

## What you need

- Git and Docker with Compose v2.
- Memory: OpenSearch runs with a 512 MB Java heap. On a nearly empty instance its container used about 1.4 GiB, so plan for a host with 4 GiB or more for the whole stack. These are observations from a development instance, not a sizing guide.
- On Linux hosts, OpenSearch's own documentation asks for `vm.max_map_count=262144` for production use.
- Time for the first start: it compiles the server in release mode and builds the web app, which takes several minutes. Later starts reuse the Docker cache.

## What is supported

| Supported | Not supported |
|---|---|
| linux/amd64 with the Compose files of the release | arm64; other ways of running the services |
| A new install | |
| An upgrade from the **previous release** (from an older one: release by release) | Skipping releases |
| [Restore or move](#restore-or-move-to-another-host) to another amd64 host, with the backup's release or a newer one | Going down to an older release, except by restoring its backup |
| A [new address](#changing-the-address) | |
| The bundled PostgreSQL, object store and OpenSearch | Your own PostgreSQL, S3 or OpenSearch; an upgrade without downtime |

## Install from the release zip

Every release on [GitHub Releases](https://github.com/penfii/penfii/releases) has `penfii-vX.Y.Z-docker.zip` and a `SHA256SUMS` file. The ZIP holds `compose.yaml`, `.env.example`, `minio/setup.sh`, the backup and rehearsal scripts, a README and the licence. Its `compose.yaml` pulls `ghcr.io/penfii/core-api`, `web` and `opensearch` at the release's own version (images are `linux/amd64`). It uses the same services, volumes, networks, database roles and container restrictions as the source install below.

```sh
sha256sum -c SHA256SUMS --ignore-missing
unzip penfii-vX.Y.Z-docker.zip && cd penfii
cp .env.example .env     # edit it as described under Install
docker compose pull
docker compose up -d
docker compose run --rm admin-cli bootstrap --email owner@example.com --display-name Owner --workspace-name Penfii --time-zone Asia/Seoul
```

Everything under [Install](#install) about `.env` and [Create the first account](#create-the-first-account) applies unchanged; skip the clone and the build. `docker compose ps --all` shows the services healthy and `db-setup` and `minio-setup` exited with code 0. Each image names the commit it was built from: `docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ghcr.io/penfii/core-api:X.Y.Z`.

To **upgrade**, unpack the new ZIP into a new directory, copy your `.env` over, compare it with the new `.env.example`, run `docker compose down` (no `-v`) in the old directory and `docker compose pull && docker compose up -d` in the new one. Both use the Compose project name `penfii`, so the data volumes carry over; `db-setup` applies pending migrations first. The same works for an installation made from source: keep its `docker/.env`, bring it down, and start the unpacked directory. Back up first and read [Updating](#updating) and the changelog for the versions you cross.

### Verify the release signature

Starting in v0.7.0, the release assets include `release-attestation.jsonl`, a GitHub Artifact Attestation covering the three published image digests, the install ZIP and the CycloneDX SBOM files. The signed claim names the tag and source commit. Use the expected digest from the release notes and compare the claim with the tag and commit.

    gh attestation verify oci://ghcr.io/penfii/core-api@sha256:<digest> \
      --bundle release-attestation.jsonl --repo penfii/penfii \
      --signer-workflow penfii/penfii/.github/workflows/release.yml --source-ref refs/heads/main \
      --predicate-type https://github.com/penfii/penfii/attestations/release/v1 --format json

Use the corresponding image name and digest for `web` and `opensearch`. To verify the ZIP or an SBOM, pass its downloaded path in place of the OCI reference. You can verify on a connected machine before copying the checked ZIP and images to an offline server. Docker installations do not require this check.

## Install

```sh
git clone https://github.com/penfii/penfii.git
cd penfii
git checkout v0.9.0      # a release tag; leave this out to run the latest commit of the default branch
cd docker
cp .env.example .env
```

Edit `.env`:

- Replace every `CHANGE_ME`: the PostgreSQL password and the passwords of the two database roles (`PENFII_DB_OWNER_PASSWORD`, `PENFII_DB_RUNTIME_PASSWORD`; letters and digits only, they are placed inside a connection URL) and the object storage key pair (8 or more characters).
- Set `PENFII_PUBLIC_URL` to the address people will open, with no path (`https://penfii.example.com`). The default is `http://localhost:8080`.
- Keep the limits in the file or change them; core-api needs each of them (see [Configuration](configuration.md)).

Then build and start:

```sh
docker compose up -d --build
docker compose ps --all  # long-running services should be healthy; db-setup should exit with code 0
```

Compose refuses to start and names the variable when a required value is missing from `.env`.

## Create the first account

There is no sign-up page. Create the first account and workspace once, with the operator tool:

```sh
docker compose run --rm admin-cli bootstrap \
  --email owner@example.com --display-name Owner --workspace-name Penfii --time-zone Asia/Seoul
```

The command asks for the password without showing it (and again to confirm). In a script, pipe it in instead: `printf '%s' "$PW" | docker compose run --rm -T admin-cli bootstrap ... --password-stdin`. Avoid `--password <value>`: it stays in the shell history and the process list. Use 15 to 128 characters and avoid known weak passwords. `bootstrap` refuses to run when any user already exists.

### Adding other people

An invitation is a link, and sending it by e-mail is optional:

- Owners and admins invite people in the web app (Administration, Invitations) or through MCP (`invitation_create`). The invitation link is given right away; copy it and pass it on. This works without any e-mail setup and is not a warning. The link is not stored and cannot be shown again: "New link" in the list (or `invitation_reissue`) makes a new one, and the previous one stops working. Inviting an address that already has a valid invitation does not replace its link.
- The link starts with `PENFII_PUBLIC_URL`: set it to the `https://` address people open, not to `localhost` (a loopback or plain-HTTP address gives invitations without a link, and no mail). The link has the invitation secret in its path (`/invite/<secret>`): the bundled web container (Caddy) writes no access log, but a reverse proxy in front of it may; keep it from logging paths under `/invite/`, or treat that log like a list of links.
- To have Penfii mail the link as well, set the `PENFII_SMTP_*` variables in `docker/.env` (see [E-mail](configuration.md#e-mail)) and set `PENFII_PUBLIC_URL` to the address people really open: the links in the mail start with it. A mail that fails to send does not fail the invitation.
- With e-mail on, people who forget their password reset it themselves from the login page; without e-mail an operator sets it with `admin-cli user-set-password`.
- `admin-cli create-user` creates a new account and adds it to an existing workspace (`--workspace <id>`, from `admin-cli workspace-list`; `--role` defaults to `MEMBER`). For an account that already exists, use `admin-cli workspace-add-member`. See [Operations](operations.md#adding-people-to-a-workspace).

## Check that it works

Open `PENFII_PUBLIC_URL` and sign in. A quick end-to-end check: create a project and a ticket, attach a file to the ticket and download it again, then search for the ticket title.

Health probes, through the web container:

```sh
curl http://localhost:8080/healthz     # liveness
curl http://localhost:8080/readyz      # readiness: PostgreSQL, search, and background workers
```

For monitoring, watch `/readyz` and alert on `"status": "degraded"` too, not only on the status code or on Docker's health state: see [Health checks](operations.md#health-checks) and [Logs](operations.md#logs).

## Where the data lives

The stack keeps its data in named volumes. They survive `docker compose down` and container re-creation. Never use `docker compose down -v` unless you mean to erase everything.

| Volume | Holds | Back it up? |
|---|---|---|
| `penfii_penfii-pg` | PostgreSQL: all workspace data | **Yes** |
| `penfii_penfii-files` | MinIO: uploaded files, and MinIO's own accounts (including the app account, see [Object storage access key](#object-storage-access-key)) | **Yes** |
| `penfii_penfii-os` | The OpenSearch index | No. It is derived data; rebuild it with `docker compose run --rm admin-cli search-reindex` |

### Backup

Run these commands in the unpacked release ZIP's `penfii/` directory, or in `docker/` for a source install. Use
the standard Compose stack on a Linux Docker host with Bash, `flock`, `curl` and the usual core utilities.
Keep the source's Compose settings in its `.env` file. The script uses that file and the supplied Compose template.

```sh
mkdir -m 700 -p ~/penfii-backups
scripts/backup.sh --pause ~/penfii-backups/2026-12-07
```

- `--pause` produces a **consistent** backup. It stops core-api and its workers, dumps PostgreSQL and reads
  every object referenced by that snapshot through S3, including avatars. It then stops MinIO and archives
  the volume while writes are paused. Use one core-api container and disconnect other clients that can write
  Penfii file metadata. Keep any separate database and S3 writers idle throughout. The pause covers the
  database dump, reading and hashing every referenced object, archiving the volume and waiting for the
  services to restart. It grows with the number of objects and the amount of stored data. The script restarts
  the services on failure or interruption too. Use this mode before upgrades and for disaster-recovery backups.
  The restore rehearsal proves the archive's integrity by comparing the restored objects to the saved hashes.
- `--online` keeps the services running and produces a **best-effort** backup. The PostgreSQL dump and object
  reference list share a snapshot. The read-only volume archive is independent and can contain missing or
  different bytes. If tar reports a change during the read, the manifest records `archive_changed_while_reading yes`.
- `SOURCE_PROJECT` defaults to `penfii`. Set it if the source stack uses `docker compose -p`. `SOURCE_ENV`
  defaults to the install's `.env`. Set it to an absolute path when taking a backup of an existing stack
  with tools from a newly unpacked ZIP. `SOURCE_COMPOSE_FILES` (absolute paths separated by `:`) names the Compose
  files the stack runs with besides `compose.yaml`, such as an override that changes a network: from `compose.yaml`
  alone, Compose 2 sees such a network as changed, stops the stack and recreates the network.

Use a new output directory outside the install or repository, with an existing parent. The caller writes the
directory and files with modes 700 and 600. Each complete backup contains the PostgreSQL dump, the file store
archive, a copy of `.env`, the snapshot report and object references, and a manifest with the backup class and
image IDs. The completion marker is authoritative. A consistent backup also contains object SHA-256 hashes,
writes `SHA256SUMS` and returns 0. A
completed best-effort backup writes `BEST-EFFORT.sha256` and returns 2. Other failures leave no completion
marker. Keep completed backups private.
[Protecting backups and off-site copies](#protecting-backups-and-off-site-copies)

#### Schedule backups

`scripts/backup-run.sh PARENT_DIR` is the command for a timer. Each run

1. takes a `--pause` backup into `PARENT_DIR/<UTC time, 20261224T021500Z>`;
2. reads every file of it again and checks `SHA256SUMS`, and that no file is missing from the list;
3. with `BACKUP_AGE_RECIPIENT` (one or more [age](https://age-encryption.org) public keys, separated by spaces) and `BACKUP_OFFSITE_DIR`, writes `<time>.tar.age` and `<time>.tar.age.sha256` there. Set both or neither: it never writes a clear-text copy. `age` is needed only for this;
4. writes `PARENT_DIR/erasures.jsonl`, the [list of what was erased for good](#how-long-to-keep-backups), and a copy of it into `BACKUP_OFFSITE_DIR`. The entries of the list already in either place stay;
5. with `BACKUP_AFTER_COMMAND`, runs that shell command with the encrypted copy (without one, the backup directory) as `$1`. Upload or synchronise there ([what to take along](#send-the-copy-elsewhere));
6. with `BACKUP_KEEP=N`, deletes backups and copies beyond the newest N. **Without it nothing is ever deleted.** Only directories and copies named like this script's runs are looked at, so backups you made by hand or before an upgrade are never counted or deleted; a damaged one is neither counted nor deleted, only reported; an unfinished or best-effort one is left alone. Nothing is deleted after a run in which anything failed. What `BACKUP_AFTER_COMMAND` sends elsewhere is kept or expired there.

It exits with status 0 only when every step succeeded, and records the result for [`doctor`](operations.md#doctor), which warns when the last successful run is older than `PENFII_BACKUP_MAX_AGE_HOURS` (48) or its off-site step failed, and fails when the last run failed.

```sh
mkdir -m 700 -p /srv/penfii-backups /srv/penfii-offsite
BACKUP_KEEP=14 BACKUP_AGE_RECIPIENT=age1yourpublickey BACKUP_OFFSITE_DIR=/srv/penfii-offsite \
  scripts/backup-run.sh /srv/penfii-backups
```

##### Backups made by another tool

An install that backs up some other way (a deployment script, `backup.sh` run by hand, a volume snapshot tool) reports the result itself, or `doctor` keeps saying that there is no backup. After each run, on the install:

```sh
docker compose run --rm -T admin-cli erasures export > erasures.jsonl   # keep it apart from the backups
docker compose run --rm -T --no-deps admin-cli backup-record --ok --verified --offsite ok
```

- `--verified` only when the finished backup was read back and checked (checksums, or a restore). Without it `doctor` warns that the backup was not verified.
- `--offsite` says what became of the copy kept elsewhere: `ok`, `failed`, or `none` (the default) when there is no such copy.
- When the backup failed: `backup-record --failed`. The time of the last success is kept.
- Only these words are stored, no paths or names. The [age limit](operations.md#doctor) is the same as for `backup-run.sh`, and only `backup-run.sh --rehearse` records a restore rehearsal.

##### Send the copy elsewhere

`$1` is only the `.tar.age` file. The receiving side also needs `$1.sha256` (without it `--check` fails there) and `erasures.jsonl`, which lies next to them. For a mounted network drive:

```sh
BACKUP_AFTER_COMMAND='cp "$1" "$1.sha256" "$(dirname "$1")/erasures.jsonl" /mnt/nas/penfii/'
```

Put the value in single quotes, so that `$1` is read when the command runs and not before.

Two more forms:

- `scripts/backup-run.sh --check DIR --max-age-hours 26` prints one line and exits 0 only if the newest backup (or `.tar.age` copy) in `DIR` is younger than that and matches its checksum. It needs no Docker and no private key, so run it on the machine that receives the copies: it finds a transfer that stopped part of the way or damaged bytes. The checksum is not a signature, and only a rehearsal shows that a copy restores.
- `scripts/backup-run.sh --rehearse DIR` runs the [restore rehearsal](#restore-rehearsal) (`restore`, `verify`, `down`) on the newest backup of `DIR` and records the result. Run it once a month.

Run it as an account that can use Docker, read the source's private `.env` and write to the parent directory, at a quiet time (core-api is stopped during the backup). Have the scheduler tell you about a failure: cron mails the output when `MAILTO` is set, and systemd can start a unit with `OnFailure=`.

```cron
MAILTO=ops@example.com
15 2 * * * cd /srv/penfii && BACKUP_KEEP=14 scripts/backup-run.sh /srv/penfii-backups >/dev/null
30 3 1 * * cd /srv/penfii && scripts/backup-run.sh --rehearse /srv/penfii-backups >/dev/null
```

With systemd, create `penfii-backup.service` and `penfii-backup.timer` under `/etc/systemd/system/`, set `User=` to the installer account if it owns the mode-600 `.env` (or grant the backup account read access with a file ACL), and run `systemctl enable --now penfii-backup.timer`.

```ini
# penfii-backup.service
[Unit]
Description=Back up Penfii
OnFailure=your-alert@%n.service

[Service]
Type=oneshot
User=penfii-backup
WorkingDirectory=/srv/penfii
UMask=0077
Environment=BACKUP_KEEP=14
ExecStart=/srv/penfii/scripts/backup-run.sh /srv/penfii-backups
```

```ini
# penfii-backup.timer
[Unit]
Description=Run the Penfii backup daily

[Timer]
OnCalendar=*-*-* 02:15:00
Persistent=true

[Install]
WantedBy=timers.target
```

A failure that stops the timer itself sends nothing; the age check of `doctor` and `--check` is what notices it.

#### How long to keep backups

A backup still holds what was deleted or erased after it was made, so keep none for longer than you need it. General advice for every installation:

| Backup | Keep |
|---|---|
| Scheduled (`backup-run.sh`) | the newest `BACKUP_KEEP`, for example 14 |
| Taken before an upgrade | 30 days after the upgrade was accepted |
| Any other manual backup | 30 days |
| Best-effort copies made around an upgrade | 7 days |

- Longer only with a written reason and date, and 90 days at most.
- Keep the newest verified manual backup until enough verified scheduled backups exist.
- Deleting them is never automatic: `backup-run.sh` does not touch them. Note the date when you make one. Backups of an upgrade often sit one folder down.
- Their off-site copies expire on the same day.
- **After restoring any older backup, run `admin-cli erasures apply ... --apply` with the newest `erasures.jsonl` before opening the service** (without `--apply` it only counts; `restore.sh --erasures` does it for you), so that what was erased since is erased again. If it exits with status 1, something is held back: keep the service closed until it is resolved.
- **If you have shortened `PENFII_DOC_RECORD_RETENTION_DAYS` since that backup**, set the shorter period again in the restored Compose file (`core-api` → `environment`; in `.env` alone it does nothing) before opening the service ([Automatic Doc records](operations.md#automatic-doc-records)).

Each upload attempt writes to its own object key. The database publishes the winning key with the file's state and type. The `storage` consumer checks attempts 15 minutes after their [size-based write budget](configuration.md#files) and removes their objects when no file owns the key. This also covers an upload that lost its connection after writing the object.

Rolling back to v0.5.3 or earlier before the cleanup check can leave an unclaimed attempt's object in the bucket. To find these leftovers, list the `workspaces/*/files/*/uploads/` keys that no `penfii.files.storage_key` names.

Upgrading from v0.5.3 while an upload is in flight can leave rare, harmless staging objects such as `…/g1.u<uuid>` in the bucket.

### Restore or move to another host

`scripts/restore.sh` puts a backup into an install directory for real: mail, Push, automations and MCP work as before.

1. Stop the installation the backup came from (`docker compose down`) and keep it stopped. Two running copies send every mail and Push twice and run automations twice.
2. On the target host, unpack the ZIP of the **same or a newer release** into a new directory. Do not write a `.env`: the backup's `source.env` becomes it. Copy the backup directory there.
3. In the new directory:

   ```sh
   scripts/restore.sh --source-stopped --erasures /path/to/erasures.jsonl /path/to/backup
   # under another address:
   scripts/restore.sh --source-stopped --erasures /path/to/erasures.jsonl --public-url https://penfii.example.com /path/to/backup
   # a move with nothing written since the backup, so that people stay signed in:
   scripts/restore.sh --source-stopped --erasures /path/to/erasures.jsonl --keep-sessions /path/to/backup
   ```

`--erasures` is the newest [list of erasures](operations.md#keep-the-list-of-erasures): export it from the old installation before stopping it, or take `erasures.jsonl` that `backup-run.sh` keeps. What it names is erased again before the service starts; if something is held, the service is not started and the script says what to do. Say `--no-erasures` only when there is no list (a backup of v0.7.2 or earlier with nothing erased since).

It refuses without `--source-stopped` or an answer about erasures, when `.env` exists, and when the Compose project (`penfii`, or `RESTORE_PROJECT`) has a container or volume, and changes nothing then. It restores the database and the files, starts everything (a newer release migrates here), compares row counts and file hashes with the backup and rebuilds the search index. If it fails, `docker compose down -v` in that directory removes what it made; then remove `.env` and try again. Settings that pin `PENFII_VERSION` in the backup's `.env` still pin it.

**Sessions.** `restore.sh` ends every session (`admin-cli end-sessions`), so everybody signs in again. Web Push goes off with the sessions and does not come back by itself: each person turns it on again in each browser (Settings > Notifications). A tab left open over a restore would otherwise go on showing what the restore removed, and miss what is written afterwards. A tab that meets the ended session goes to the sign-in page and keeps what its person had typed for their next sign-in. A message that had failed to send, or was not answered yet, is shown again when they sign in again in that same tab, for them to send; a file the server no longer has is named, to be attached again. For a move to another host in which nothing was written after the backup, `--keep-sessions` leaves them.

Sessions are not ended when the backup pins a release without `end-sessions` (v0.7.2 and earlier, as when you go back; the script says so at the end) or when you restore in another way. Then ask everyone to reload every open Penfii tab, and have people sign out their other devices: sessions ended since the backup work again.

**Change numbers and revisions.** A backup also holds the numbers by which open tabs and AI apps notice a change (`changeSeq`) and by which Penfii notices that two people edited the same thing (`revisionNo`, `version`). Going on from them would give numbers a second time that somebody still holds from before the restore. So `restore.sh` always runs `admin-cli after-restore --apply`, with `--keep-sessions` too: every number goes on from a new, much higher one. If that fails, the service is not started. What people will notice:

- An edit that was not saved before the restore meets the "somebody changed this" screen once, even if nobody did. That is intended: look at both and save again.
- The next revision in a Ticket's History is numbered much higher than the one before it. No revision is missing.

Have AI apps start their work again after a restore, and check Ticket keys and links that were open or noted down: a Ticket made after the backup is gone, and its key (`PFI-123`) can be given to another one. [What the command guarantees](operations.md#numbers-after-a-restore) is described in Operations. A backup that pins a release without the command is restored without it; the script says so at the end.

**What else comes back** with an older backup, in every case: revoked app connections, webhooks and invitations (until they expire) work again, removed members and disabled accounts are active again, and earlier passwords apply. Check what matters and take it away again.

#### Changing the address

Set `PENFII_PUBLIC_URL` (with `--public-url` above, or in `.env` followed by `docker compose up -d`). This changes the address only: if the new one reaches this host on another port, set `PENFII_HTTP_PORT` in `.env` as well and run `docker compose up -d`. "Checked" was tried or read in the code; "expected" is how browsers and the protocol behave and was not tried.

| What | Effect | How we know |
|---|---|---|
| Sign-in | Everybody signs in again: the session cookie belongs to the old host name. | Checked (code) |
| Files and attachments | Download as before: the app uses relative addresses. | Checked (restore under another address) |
| Pending invitations | Their links carry the old address: **Re-issue link** for each. | Checked (code) |
| MCP clients | Connect again: a token is bound to the old resource address. | Checked (code) |
| External sign-in | Register `<new address>/v1/auth/<provider>/callback` as a redirect URI at the provider. | Checked (code) |
| Web Push | Subscriptions belong to the old address in each browser: turn Push on again at the new one. | Expected |
| Links written in Doc bodies | Absolute links to the old address stay as written and no longer count as links between Docs. | Checked (code) |

### Database checks and restoring by hand

Use the [restore rehearsal](#restore-rehearsal) to start the whole service on a copy. For a database-only
check, `scripts/restore-check.sh` dumps and restores into a scratch database with the roles already present.
It compares migration history, row counts and schema objects, and checks the runtime role's privileges.
Use it on a scratch server. It refuses to replace a database it did not mark as its own.

Roles are outside the PostgreSQL dump. To recover onto a fresh stack, provision the matching owner and
runtime roles before loading the dump. Run provisioning again after loading it so grants and timeouts are
applied, then run `ANALYZE` (a dump has no planner statistics; see [Checks before, during and after the upgrade](#checks-before-during-and-after-the-upgrade-of-a-large-installation)). The rehearsal does all three. Point-in-time recovery would require a separate WAL archiving setup.

**Erase again before opening the service.** A backup holds what was erased for good after it was made. When you restore it for use, run `admin-cli erasures apply /dev/stdin --apply < erasures.jsonl` (without `--apply` nothing changes) with your newest erasure list after the database is loaded and before anyone can reach the service ([Operations: Deleted and erased content](operations.md#deleted-and-erased-content)).

**Move the numbers on, and rebuild the search index.** After loading a dump by hand, and after putting back an older disk, volume or virtual machine snapshot, Penfii cannot tell that it went back in time. With core-api stopped, before the erasures above:

```sh
docker compose stop core-api
docker compose run --rm --no-deps admin-cli after-restore           # counts only
docker compose run --rm --no-deps admin-cli after-restore --apply
docker compose run --rm --no-deps admin-cli end-sessions --apply    # everybody signs in again
docker compose up -d
docker compose run --rm admin-cli search-reindex
```

Without `after-restore` nothing protects against an old tab or AI app that overwrites newer text ([Numbers after a restore](operations.md#numbers-after-a-restore)).

### Restore rehearsal

Use a complete backup. The rehearsal uses the backed-up image references and starts a new Compose project
with separate volumes and networks, with the web proxy on a loopback port. Mail, push and MCP are disabled,
and the copied API and data services are on internal networks. Backups from the earlier source-checkout
rehearsal script use the images from the current Compose file. Use the original release images for those backups.
If a rehearsal from the earlier source-checkout script is still running, use that version of the script to
run `down DIR` with its original rehearsal settings before starting a new rehearsal.

```sh
backup=~/penfii-backups/2026-12-07
scripts/restore-rehearsal.sh restore "$backup"
scripts/restore-rehearsal.sh verify  "$backup"
scripts/restore-rehearsal.sh down    "$backup"
```

- `restore` validates the backup checksums, refuses an existing Compose project, creates database roles and
  loads the dump into an empty rehearsal database and runs `ANALYZE` on it. It then restores the file store and starts the services.
  It copies the MinIO setup script with permissions that let a non-root container read it.
- `REHEARSAL_PROJECT`, `REHEARSAL_PORT` and `REHEARSAL_SUBNET` select the project, loopback port and frontend
  range at restore time. The defaults are `penfii-rehearsal`, `18080` and `172.29.250.0/24`. Choose a range
  that does not overlap the source's `PENFII_FRONTEND_SUBNET` or other Docker networks.
  The rehearsal's `data` and `rehearsal-edge` networks have no range, so Docker gives each of them a whole /16 of its
  address pools. On a host where the pools are nearly used up ("all predefined address pools have been fully
  subnetted"), set `REHEARSAL_DATA_SUBNET` and `REHEARSAL_EDGE_SUBNET` too, for example `172.29.251.0/26` and
  `172.29.251.64/26`. No range may overlap another one or an existing Docker network. Two rehearsals that run at
  the same time need different projects, ports and ranges: with the same range the second one fails to start.
- `verify` checks `/readyz`, the restored database, and readability of every object referenced by the dump.
  It uses the object measurements from before core-api starts, so cleanup of old uploads cannot change the
  result. For a consistent backup it also compares every object's SHA-256. It rebuilds search, checks the resulting
  indices, and requires zero dead deliveries. The backup class and result go into `verify.txt`. A successful
  check of a best-effort backup still returns 2 because point-in-time consistency is unproven. Older backups
  without a recorded class are treated as best-effort.
- `down` reads the recorded project and verifies its ownership marker before removing it and its volumes.
  It removes the private rehearsal configuration and retains the backup and verification report.
  Run it after a failed restore that created a project, then start again.

For an application check, open the rehearsal address, sign in with a test account, open a ticket and a
document, download an existing file, upload a new one and search for an item the account can open.

### Protecting backups and off-site copies

A backup is a copy of everything the service can do. Treat the directory `scripts/backup.sh` makes (and any dump or volume archive you make by hand) like the production secrets, because it is.

**What is in it**

| File | Holds | Reading it gives |
|---|---|---|
| `penfii.dump` | the whole database | all workspaces, messages, documents and tickets, every password hash, session and sign-in record, the sealed authenticator secrets and recovery-code hashes. With no `PENFII_MFA_ENCRYPTION_KEY` it also holds the key that opens those secrets |
| `penfii-files.tar.gz` | the file store volume | every uploaded file, and MinIO's accounts with their keys |
| `source.env` | a copy of `.env` | the PostgreSQL, owner, runtime and MinIO root and app passwords, `PENFII_WEBHOOK_KEK`, `PENFII_MFA_ENCRYPTION_KEY` if set, `PENFII_SMTP_PASSWORD`, `PENFII_VAPID_PRIVATE_KEY` |

Anyone who has the dump and `source.env` together has the data and the keys to read it. Keep that in mind when you choose where a copy goes.

**Rules for a copy that leaves this machine**

1. **Encrypt it before it leaves** with a tool you trust, such as [age](https://age-encryption.org) or GnuPG. Penfii does not encrypt backups itself and has no backup service or key store of its own; do not invent an encryption format.
2. **Keep the key apart from the data.** The passphrase or private key must not sit in the same bucket, drive or folder as the encrypted file (a password manager, a printed copy in a safe, another person). A key next to the data protects nothing.
3. **Know what losing the key means.** An encrypted backup whose key is lost is unrecoverable, and so is a database whose `PENFII_MFA_ENCRYPTION_KEY` is lost (authenticator secrets cannot be read; people use a recovery code or you run `user-mfa-reset`, see [operations](operations.md#two-step-verification-and-backups)). Keep the key in at least two places that cannot be lost together.
4. **If you set `PENFII_MFA_ENCRYPTION_KEY`, keep it apart from the dump** (so a stolen dump does not also carry it), and back it up separately. `source.env` copies it, so for an off-site copy either encrypt `source.env` under a different key from the dump's, or keep the off-site copy without `source.env` and store the secrets separately in a password manager.
5. **Rotate after exposure.** If a backup, a `.env` or a log with secrets may have been seen by someone else, change the passwords in it (PostgreSQL roles, MinIO keys, SMTP, webhook key) and tell people to reset theirs if the dump leaked. A copy of the dump cannot be recalled.
6. **Do not put secrets in version control, tickets, chat or CI logs.** Never commit `.env` or a backup directory (the script refuses a backup inside the repository). `git` history is forever; the repository's gitleaks check is a last net, not a plan.
7. **Delete what you no longer need** ([how long to keep backups](#how-long-to-keep-backups)), above all decrypted copies and the clear-text backup directory once an encrypted copy exists and has been tested.

**An example with age** (`age` for the key pair, `tar` keeps the 700/600 modes):

```sh
# once: make a key pair. Store penfii-backup.key in a password manager or print it; NOT next to the backups.
age-keygen -o penfii-backup.key          # prints the public key, "age1..."
# each backup:
scripts/backup.sh --pause ~/penfii-backups/2026-11-20
tar -C ~/penfii-backups -cf - 2026-11-20 | age -r age1...yourpublickey -o 2026-11-20.tar.age
# now 2026-11-20.tar.age may be copied off the machine; delete the clear-text directory when you no longer need it
```

With GnuPG instead of age, the encryption step is `tar -C ~/penfii-backups -cf - 2026-11-20 | gpg --symmetric --cipher-algo AES256 -o 2026-11-20.tar.gpg` (it asks for a passphrase; store that like the age key) and decryption is `gpg --decrypt 2026-11-20.tar.gpg | tar -x -C ~/penfii-restore`.

**Prove that you can get it back** before you rely on it. The same rehearsal does it, from the decrypted copy, from the corresponding unpacked release ZIP or source installation with its images available:

```sh
mkdir -p ~/penfii-restore
age -d -i penfii-backup.key 2026-11-20.tar.age | tar -x -C ~/penfii-restore
scripts/restore-rehearsal.sh restore ~/penfii-restore/2026-11-20
scripts/restore-rehearsal.sh verify  ~/penfii-restore/2026-11-20
scripts/restore-rehearsal.sh down    ~/penfii-restore/2026-11-20
```

A restore from an encrypted copy that was decrypted with a wrong key fails at the decrypt step, before anything is restored. Delete `~/penfii-restore` afterwards.

### Upgrading an installation that used one database role

Compose's `db-setup` does not move ownership. For a volume created before the owner and runtime roles existed, set `PENFII_DB_OWNER_USER=penfii` and `PENFII_DB_OWNER_PASSWORD` to `POSTGRES_PASSWORD`, set a new `PENFII_DB_RUNTIME_PASSWORD`, and start as usual. `db-provision` leaves the existing owner role as it is (it may still be a superuser) and adds the runtime role. Moving ownership off the superuser (`REASSIGN OWNED`) is optional and is not done by Compose.

## Network and TLS

By default the web container is published on `127.0.0.1` only (`PENFII_HTTP_BIND`, `PENFII_HTTP_PORT`). PostgreSQL, MinIO, OpenSearch and core-api are not published at all; the OpenSearch image has no security plugin (no authentication or TLS), so it must stay unreachable from outside the Compose network.

For anything beyond your own machine, put a TLS reverse proxy in front of the web container:

- Forward every path to the web container (it forwards `/v1`, `/oauth`, `/mcp`, `/.well-known/*`, `/healthz` and `/readyz` to core-api and serves the app for the rest), and let WebSocket upgrades through.
- Set `PENFII_PUBLIC_URL` to the public `https://` origin. A value starting with `https://` also marks the session cookie `Secure`, so use it only when TLS really is in front.
- Add `Strict-Transport-Security` at the proxy; the web container leaves it to the proxy.
- Sign-in attempts are throttled per client address, taken from `X-Forwarded-For` only when the request comes from a proxy you name. The web container trusts private address ranges (`PENFII_EDGE_PROXIES`); core-api trusts only the web container, which is the only other container on the private `frontend` network (`PENFII_FRONTEND_SUBNET`, `PENFII_TRUSTED_PROXIES`), so nothing else on the host's Docker networks can forge an address for it. This fits a proxy on the same machine as Penfii, or no proxy at all. A proxy on **another** machine, private or public (a LAN proxy, a cloud load balancer, a CDN), must be added to `PENFII_TRUSTED_PROXIES` (keeping the frontend subnet), and a public one to `PENFII_EDGE_PROXIES` as well, otherwise all visitors appear to come from the proxy and share one throttle; core-api logs a warning naming such a proxy's private address. The commented examples in `docker/.env.example` show the format.
- Inside Compose, the containers are separated. Only the web container is on the `frontend` network with core-api, and of the two only core-api needs a route out (mail, external sign-in); the data services have none. PostgreSQL, OpenSearch and MinIO are on an `internal` network with no route out. The containers drop every Linux capability they do not need and cannot gain new ones; core-api and web run as a non-root user on a read-only file system.

To use a different port, change `PENFII_HTTP_PORT` and the port in `PENFII_PUBLIC_URL` together.

Docker allocates the internal `data` range by default. To pin it, set `PENFII_DATA_SUBNET` to an unused CIDR in `.env` and include `-f compose.yaml -f compose.data-subnet.yaml` on every Compose command. For an existing stack, schedule a maintenance window, back up first, then run `docker compose down` using the current Compose files before starting with the new overlay. Keep the volumes. Pass the overlay's absolute path as `SOURCE_COMPOSE_FILES` to backup and rehearsal commands.

### Supported ways to open Penfii (secure context)

The web app needs the browser to treat the page as a **secure context**, because it uses browser APIs that only a secure context has (`crypto.randomUUID`, the clipboard, Service Worker and Web Push). Where the browser does not, Penfii shows a notice before sign-in and does not start; there is no half-working mode and no switch to bypass it.

| How people open Penfii | Supported |
|---|---|
| An `https://` address | Yes |
| `http://localhost`, `http://127.0.0.1`, `http://[::1]` | Yes (the default install, `PENFII_PUBLIC_URL=http://localhost:8080`) |
| A reverse proxy that serves HTTPS, with plain HTTP between the proxy and Penfii | Yes: the browser sees HTTPS |
| Plain `http://` on any other IP address or host name (`http://192.168.1.10:8080`) | No |

This is the browser's verdict about which APIs the page may use. It is **not** a transport guarantee: the server still answers plain HTTP if someone reaches it that way, and the notice does not stop that. Transport security is the job of the proxy and the server settings above: TLS termination, `PENFII_PUBLIC_URL`, the `Secure` session cookie and the Origin checks. The MCP gateway keeps its own rule (`https://` or loopback only).

**Moving an HTTP installation to HTTPS**

1. Put a TLS reverse proxy in front of the web container as described above, with a certificate the browsers of your people trust.
2. Set `PENFII_PUBLIC_URL` to the new `https://` origin (and `PENFII_ALLOWED_ORIGINS` if you list origins yourself) and run `docker compose up -d`.
3. Tell people to use the new address. Sign-in sessions made over HTTP end when the cookie becomes `Secure`; invitation links made earlier still carry the old address, so re-issue pending invitations.
4. On a company network with no public name, a certificate from your own certificate authority (installed on your people's computers) or a name under a domain you own that resolves to the internal address works as well as a public one. A certificate for a bare IP address is possible but most tools do not issue one; prefer a name.

## The MCP gateway (optional)

The MCP gateway lets AI clients work in Penfii as a signed-in person, after that person approves the client in the browser. It is off by default. To turn it on, set `PENFII_MCP_ENABLED=1` in `.env` and run `docker compose up -d` again. MCP clients then connect to `PENFII_PUBLIC_URL/mcp`; a client can show fewer tools by [adding `?toolsets=`](mcp-tools.md#showing-fewer-tools). `PENFII_PUBLIC_URL` must be `https://` (or `http://localhost` / `http://127.0.0.1`), otherwise core-api refuses to start. Set `PENFII_MCP_DCR_ENABLED=1` as well for clients that register themselves. The other MCP settings are in [Configuration](configuration.md#mcp-gateway).

Set `PENFII_MCP_SMALL_FILE_MAX_BYTES` in `.env` to change the inline file limit, then
apply the Compose configuration. The default is 262144 bytes (256 KiB); explicit values
must be between 1 and 524288 bytes and no greater than `PENFII_FILE_MAX_BYTES`. Invalid
explicit values stop core-api at startup. If unset, a smaller Core file limit lowers the
effective default. Use [MCP transfer links or the web app](mcp-tools.md#files) for larger
files.

`/mcp` can answer with a **Server-Sent Events stream that stays open for up to an hour** (`subscriptions/listen`, see [Resources and live updates](mcp-tools.md#resources-and-live-updates)). The bundled web container passes it through unbuffered. Your own reverse proxy in front of it must not buffer or compress `/mcp` responses (nginx: `proxy_buffering off;` for `/mcp`, the server also sends `X-Accel-Buffering: no`; do not gzip `text/event-stream`) and must allow a response to stay open longer than the idle timeout it has for other paths (nginx `proxy_read_timeout`, a cloud load balancer's idle timeout: 60 seconds or more is enough because the server sends a keep-alive comment every 15 seconds). A proxy that buffers makes a client see no notice until the buffer fills; the client still works, by reading again.

What the tools do, the scopes and what stays in the web app are in [MCP tools](mcp-tools.md). A connection that was approved before a new scope existed keeps working with what it had; a client that needs a new scope asks the person again. A Workspace owner or admin decides in the web app which risk classes (write, destructive, administrative) are allowed; the standard policy allows reading and writing only.

## Updating

For a ZIP install, take a consistent backup with `--pause` before bringing down the old project. Rehearse it and
follow **Upgrade** in the new ZIP's README using the same Compose project and the saved settings.
[Backup](#backup) · [Restore rehearsal](#restore-rehearsal)

For a source install, take a consistent backup with `--pause`, then check out the release and rebuild:

```sh
git fetch --tags
git checkout v0.9.0
cd docker
docker compose up -d --build
```

`docker compose up` runs the one-shot `db-setup` service again before core-api starts (it is started again when its image is unchanged and re-created when the image changed), and `db-setup` applies pending database migrations with the schema owner's credential. core-api itself never migrates: it checks the history and refuses to start when it is behind. There is no upgrade guarantee between 0.x releases: read the [changelog](../CHANGELOG.md) of every release you move across before you start.

### When a migration fails

`db-setup` exits with `migrate: while executing migration <n>: ...` and core-api does not start. Each migration runs in its own transaction: nothing of the failed one is applied, **the ones before it stay**. Keep the message and the `docker compose logs db-setup` output. If no earlier migration of this upgrade was applied and the database image did not change, start the previous release again (`docker compose up -d` in its directory). Otherwise, as in any doubt, restore the pre-upgrade backup into the previous release, as under "Going back" below.

### From v0.8.0 to v0.9.0

An ordinary upgrade: [back up](#backup) with `--pause`, stop the old server, then follow [Updating](#updating):

```sh
docker compose stop core-api    # in the old directory: its writes and the migration would wait for each other
```

The ZIP's steps do this with `docker compose down`. `db-setup` applies the migration before core-api starts. Without the stop, `docker compose up -d` runs it while v0.8.0 still works; it then waits for a moment in which it gets all its tables, for two minutes at most.

**If `db-setup` ends with `the tables are in use all the time` or `deadlock detected`,** this migration changed nothing. Run `docker compose stop core-api`, let a backup or a long query that is still running end, then run `docker compose up -d` again. This shows what is still at work in the database:

```sh
docker compose exec postgres psql -U penfii -d penfii -P pager=off -c "SELECT pid, usename, application_name, state, now() - xact_start AS open_for, left(query, 60) AS query FROM pg_stat_activity WHERE xact_start IS NOT NULL AND pid <> pg_backend_pid() ORDER BY xact_start"
```

Tested on a small installation with the published v0.8.0 images: with the old server stopped first, and with `docker compose up -d` alone while ten clients kept writing.

- **Database:** one migration, `0013_after_v0_8_0.sql`. It adds the AI app's name to history rows and fills it in from the MCP call log where it can, gives events waiting to be delivered a new order and index, gives each Project the lowest change number a reader may continue from, lets new Doc Versions say whether a restore made them, adds the tables of the automatic Doc records, and a counter for AI apps' token refreshes that were sent twice. It deletes no content. **Time:** Penfii is closed for about 10 seconds for each million history entries (Ticket revisions and activity) on a fast disk, several times that on a slow one; 2.2 million took 21 seconds and wrote 4.5 GB of WAL on a test machine, so have some GB free. A small installation needs a second or two.
- **Object store:** the image moves to `pgsty/silo:RELEASE.2026-12-26T00-00-00Z`, the official image as before, with the same volume, bucket and app account. It is pulled on the first `up`.
- **Search:** nothing is rebuilt. In the first minutes core-api deletes the search indices that earlier rebuilds left (they could still hold what was deleted since) and the searches OpenSearch had recorded (`top_queries-*`); the present index keeps answering. This frees disk space ([What is kept in OpenSearch](operations.md#what-is-kept-in-opensearch)). If you gave OpenSearch a `search.insights.*` setting in a file or the environment, take it out before the upgrade: the plugin it belongs to is gone and OpenSearch would not start. One you set through the API (`_cluster/settings`) does no harm to the start, but OpenSearch refuses later changes of cluster settings until you remove it: `PUT _cluster/settings` with `{"persistent":{"archived.*":null}}`.
- **Settings:** none has to be set. New and optional: `PENFII_DOC_RECORD_RETENTION_DAYS` (default `90`, `0` keeps for ever). It goes into the Compose file under `core-api` → `environment`; in `.env` alone it does nothing.
- **Docs now keep automatic records** of what saves replace, for 90 days unless you set `PENFII_DOC_RECORD_RETENTION_DAYS` ([Automatic Doc records](operations.md#automatic-doc-records)). They begin with the upgrade: earlier states are not recovered. The list of erasures gains the kind `docRecord`; **v0.8.0 refuses a list that holds one** ([Going back to v0.8.0](#going-back-to-v080)).
- **Automation:** rules that react to a change of the requester start to act. Look through your rules with such a trigger or condition before the upgrade, and turn off the ones that should not.
- **Afterwards:** ask people to reload open Penfii tabs.

#### Going back to v0.8.0

**If only `db-setup` failed, do not go back this way.** Coming from v0.8.0 nothing was changed: start v0.8.0 again in its own directory (`docker compose up -d`).

After v0.9.0 has run, going back is a restore of the backup taken before the upgrade into v0.8.0, never a start of v0.8.0 on the upgraded volumes. Everything written since that backup is lost to v0.8.0. Go on from one step to the next only when it has worked.

1. In the v0.9.0 directory: keep a copy of the present state, stop the server so that nothing more is written or erased, and write the list of what was erased for good.

   ```sh
   scripts/backup.sh --pause /path/to/backup-of-v0.9.0 && echo "copy written" || echo "STOP: no copy"
   docker compose stop core-api
   docker compose run --rm -T admin-cli erasures export > erasures.jsonl && echo "list written" || echo "STOP: no list"
   ```

   After a `STOP` do not go on; the installation is still whole. Without the copy, step 4 deletes the only record of what was written since the upgrade. Without the list, what was erased for good since the backup comes back. An empty `erasures.jsonl` is right only if nothing was ever erased for good. Do this while nobody works: `backup.sh` starts the server again when it is done, and what is written before the stop is not in the copy.

   `backup.sh` needs a core-api that starts. If that of v0.9.0 does not (`core-api is not running`), keep at least the database, which holds no uploaded files, and go on with the list:

   ```sh
   docker compose exec -T postgres pg_dump -U penfii -Fc penfii > v0.9.0.dump && echo "copy written" || echo "STOP: no copy"
   ```
2. Take out the kind that v0.8.0 does not know:

   ```sh
   grep -v '"docRecord"' erasures.jsonl > erasures-0.8.0.jsonl || true
   ```
3. Unpack the v0.8.0 ZIP into a new directory, without a `.env`, and try the old backup there. This runs beside the installation and does not touch it:

   ```sh
   scripts/restore-rehearsal.sh restore /path/to/backup-of-v0.8.0
   scripts/restore-rehearsal.sh verify  /path/to/backup-of-v0.8.0
   scripts/restore-rehearsal.sh down    /path/to/backup-of-v0.8.0
   ```
4. Only when step 1 has written the copy and the list and `verify` has passed, in the v0.9.0 directory. **This deletes the upgraded database and files:**

   ```sh
   docker compose down -v
   ```
5. In the v0.8.0 directory:

   ```sh
   scripts/restore.sh --source-stopped --erasures /path/to/erasures-0.8.0.jsonl /path/to/backup-of-v0.8.0
   ```

The v0.8.0 restore does not move change numbers on: have everyone reload their tabs and AI apps start again.

### From v0.7.2 to v0.8.0

**v0.8.0 changes the system under the database** (`postgres:17.12-bookworm`, Debian 12, to `postgres:17.12-trixie`, Debian 13: same PostgreSQL version, same volume). Every installation that uses the bundled Compose files changes with this upgrade; there is no setting to stay. The first start rebuilds the database indexes ([Collation](operations.md#collation)) and takes longer.

1. `scripts/backup.sh --pause` ([Backup](#backup)), and check that it completed.
2. `docker compose down` (**without** `-v`) with the old files. The old core-api must not be running: writing through an index sorted by other rules can store duplicates.
3. In the new ZIP's directory, with the same project name and `.env`: `docker compose pull`, then `docker compose up -d --wait --wait-timeout 900`.
4. Before people use it: `docker compose logs db-setup` shows the three `collation:` lines, and `docker compose run --rm --no-deps admin-cli doctor` shows `collation` `OK`. Sign in, search, and look at a list sorted by name.

**If `db-setup` stops with `the unique index <name> holds duplicate values`,** the database already held the same value twice, and no data was changed. Keep core-api stopped, and do not start v0.7.2 on this volume: some indexes may already be rebuilt. The backup is no way out, because its restore stops at the same index (a [rehearsal](#restore-rehearsal) before the upgrade finds this early). Remove the duplicates in the database that is running, `docker compose exec postgres psql -U penfii -d penfii`:

```sql
SELECT pg_get_indexdef('penfii.<name>'::regclass);   -- its table, columns and condition
SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off;   -- read the table, not the index
SELECT <columns>, count(*), array_agg(ctid) FROM penfii.<table> WHERE <condition> GROUP BY <columns> HAVING count(*) > 1;
```

Look at both rows and what refers to them, keep a copy, and change or remove the wrong one. Then run `docker compose up -d --wait --wait-timeout 900` again: `db-setup` repeats the rebuild. If you are not sure which row is right, ask in an issue before you change anything.

- **Deleting a message now deletes its files** that nothing else uses, for good. Tell people before they use it; a tab opened under v0.7.2 does not warn about the files. Files of messages deleted before the upgrade stay ([Storage and retention](operations.md#storage-and-retention)).
- **One database migration, `0012_after_v0_7_2.sql`,** runs in `db-setup`. It deletes no content.
- **Copies of erased content that earlier releases left:** `docker compose run --rm admin-cli scrub-erased` counts them. `scrub-erased --apply` removes them and cannot be undone: take a backup, review the counts and get approval first ([Operations](operations.md#copies-left-by-earlier-releases)). Backups made before that still hold the copies until you delete the backups.
- **External sign-in:** see [what a provider has to send](configuration.md#confirming-again-through-a-provider) before people with a password rely on it to confirm sensitive actions.

- **Push subscriptions now belong to a sign-in.** Ending a session (sign-out, **Signed-in devices**, a password or e-mail change, two-step verification) also removes the push subscriptions it registered. A subscription made before the upgrade belongs to none until the app is opened once in that browser, which registers it again. Until then, ending that one device does not remove it: use **Sign out all other devices**, or remove the device under **Settings > Notifications**.

#### Automation rules that will act differently

v0.7.2 judged some rule conditions on an empty Ticket, and never started the rules of three triggers. A condition such as *priority is High* never held, so the run ended *no match* and did nothing; a negative one (*is not*, *is none of*, *does not contain*, *is empty*, *not*) held for every Ticket, so the rule acted on Tickets it should have left alone, and an *otherwise* branch ran in place of the *if* branch or the other way round. v0.8.0 judges the Ticket, **from the first run after the upgrade, without a new approval**: some rules start to act and others stop acting on some Tickets. A scheduled rule whose condition stays true acts again at every occurrence, on up to 50 Tickets each time.

This affects rules with:

- a condition in a branch (*if*), when the rule runs on a schedule, on a due date, is started by hand, or is started by a comment, a mirror, archive, unarchive, restore from trash or copy;
- a condition on the trigger of a rule started by one of those events;
- a condition on the trigger of any event rule about something events do not record: description, level, Sprint, Milestones, requester, author, watchers, creation or update time, subtasks;
- dates of creation, update or planned start compared by day: the day is now the one in the rule's time zone (UTC when it has none), no longer always the UTC day.

**Rules that never ran start to run.** v0.7.2 offered the triggers *a ticket is assigned* and *a field changes*, and the API accepted *requester or watchers change* (`ticket.assigned`, `ticket.field_changed`, `ticket.stakeholders_changed`), but nothing started them. v0.8.0 does: every approved rule of these kinds begins to act on the first such change after the upgrade, without a new approval.

**Two more changes that the query below does not find:**

- A trigger condition is judged only for a Ticket that the rule's approver may read, in a Project the rule was approved for. For other Tickets the rule no longer starts.
- A run that was interrupted, for example by a restart, does all its remaining steps when it continues. v0.7.2 did only the steps it had recorded and showed the run as succeeded.

**Look before you upgrade.** This lists, across all Workspaces, the rules that may be affected (it only reads; a rule whose conditions are all about other Tickets or are unaffected may be listed too). Run it in the installation's directory, before or after the upgrade:

```sh
docker compose exec -T postgres psql -U penfii -d penfii <<'SQL'
SELECT w.name AS workspace, p.name AS project, r.name AS rule, r.state, r.trigger_kind, r.event_kind
FROM penfii.automation_rules r
JOIN penfii.automation_rule_versions v ON v.id = r.active_version_id
JOIN penfii.workspaces w ON w.id = r.workspace_id
LEFT JOIN penfii.projects p ON p.id = r.project_id
WHERE r.state <> 'DELETED' AND (
  (jsonb_path_exists(v.definition, '$.branches[*].when ? (@ != null)')
     AND (r.trigger_kind <> 'EVENT' OR r.event_kind IN ('ticket.commented', 'ticket.mirror_added',
       'ticket.mirror_removed', 'ticket.mirror_placed', 'ticket.archived', 'ticket.unarchived',
       'ticket.restored_from_trash', 'ticket.copied')))
  OR (r.trigger_kind = 'EVENT' AND jsonb_path_exists(v.definition, '$.trigger.filter ? (@ != null)')
     AND r.event_kind IN ('ticket.commented', 'ticket.mirror_added', 'ticket.mirror_removed', 'ticket.mirror_placed',
       'ticket.archived', 'ticket.unarchived', 'ticket.restored_from_trash', 'ticket.copied'))
  OR jsonb_path_exists(v.definition, '$.trigger.filter.** ? (@.field == "description" || @.field == "hierarchyKind"
       || @.field == "sprint" || @.field == "milestones" || @.field == "requester" || @.field == "author"
       || @.field == "watchers" || @.field == "createdAt" || @.field == "updatedAt" || @.field == "openSubtasks"
       || @.field == "childCount" || @.otherField == "createdAt" || @.otherField == "updatedAt")')
  OR (r.trigger_kind = 'EVENT' AND r.event_kind IN ('ticket.assigned', 'ticket.field_changed',
       'ticket.stakeholders_changed'))
  OR jsonb_path_exists(v.definition, '$.** ? (@.field == "createdAt" || @.field == "updatedAt"
       || @.field == "plannedStart" || @.otherField == "createdAt" || @.otherField == "updatedAt"
       || @.otherField == "plannedStart")')
)
ORDER BY 1, 2, 3;
SQL
```

Then, for each rule, open it under the Project's or Workspace's Automation screen and use **Preview** on a few Tickets: the preview already judged branch conditions on the Ticket in v0.7.2, so it shows what the branches will do after the upgrade. v0.7.2's preview does not apply a schedule's or due date's target filter (v0.8.0's does). To hold a rule back, turn it off before the upgrade and on again after you have checked it.

#### Going back

**Going back** means restoring the backup of step 1 into v0.7.2, on empty volumes. **Never start v0.7.2 on the upgraded volumes.** Its `db-setup` stops there (`migration 12 was previously applied but is missing in the resolved migrations`), but nothing else does: its core-api only checks that its own migrations are there, so started by itself it runs and accepts writes on the upgraded database, and its database image reads indexes rebuilt for Debian 13. With the v0.8.0 scripts copied into a new v0.7.2 directory (without `.env`):

```sh
cp penfii-0.8.0/scripts/restore.sh penfii-0.8.0/scripts/restore-rehearsal.sh penfii-0.7.2/scripts/
docker compose -p penfii down -v        # deletes the upgraded database and files: check the backup first
penfii-0.7.2/scripts/restore.sh --source-stopped --no-erasures /path/to/backup
```

v0.7.2 cannot apply an erasure list: what was erased for good under v0.8.0 comes back with the old backup, and every open tab has to be reloaded ([Sessions](#restore-or-move-to-another-host)). Nothing is lost only until the first write by a person or a webhook, so decide to stay or go back while you are still at the keyboard.

On an internal test installation (586 MB database with 181 MB of indexes, 100,000 messages, 10,500 tickets) the rebuild took 3 seconds, and 42 seconds passed from `docker compose down` to healthy, including one start that was stopped on purpose during the rebuild. The data directory did not grow measurably (1.6 GB before, 1.57 GB after). Larger installations take longer.

For an installation whose outage has to be announced, rehearse both directions on a restored copy first, note the time and the disk used, announce twice that time and at least 10 minutes, keep free disk of at least twice the size of the indexes plus the database dump, and have the commands to go back written down.

### From v0.7.1 to v0.7.2

The upgrade is an ordinary one: no setting is required, and there is no database migration.

1. **Back up first** with `scripts/backup.sh --pause` ([Backup](#backup)) and keep the backup until you have checked the result.
2. **Pull the images, then bring the new version up:** `docker compose pull && docker compose up -d` in the new ZIP's directory, or `docker compose pull && docker compose up -d --build` from a checkout of the release tag. The pull matters: the official PostgreSQL image is rebuilt under the same tag with security fixes, and `up` alone keeps the image you already have.
3. **Ask people to reload every open Penfii tab.** A tab of v0.7.1 keeps working, but adding people to a Doc or sharing it more widely is refused there until it is reloaded, and unsaved text is protected between two tabs only when both run v0.7.2.
4. **API and MCP clients that share Docs:** giving more access to a Doc now needs the state that was read; read the changes in the [changelog](../CHANGELOG.md) before you upgrade.
5. **Check:** core-api answers `/readyz`; open a Project, a Doc and a channel.

**Going back:** the database is unchanged, so stop v0.7.2 (`docker compose down`, without `-v`) and start the v0.7.1 directory on the same volumes; reload the open tabs. Restore the backup only when data was damaged.

### From v0.7.0 to v0.7.1

The upgrade is an ordinary one: no setting is required, and the migration deletes nothing. It has a database migration, so the API is down while the migration runs. On a test installation with 100,000 messages and 434,000 delivery records (about 170,000 of them unfinished) the migration took under 1.5 seconds and the whole upgrade about 22 seconds from stop to healthy. The time grows with the number of unfinished deliveries; the index over 5 million messages took about 2.5 seconds.

1. **Back up first** with `scripts/backup.sh --pause` ([Backup](#backup)) and keep the backup until you have checked the result.
2. **Pull the images, then bring the new version up:** `docker compose pull && docker compose up -d` in the new ZIP's directory, or `docker compose pull && docker compose up -d --build` from a checkout of the release tag. The pull matters: the official PostgreSQL image is rebuilt under the same tag with security fixes, and `up` alone keeps the image you already have. `db-setup` runs `admin-cli migrate`, which applies the one migration `0011_after_v0_7_0.sql` (a version number for the Workspace's MCP policy, so that two administrators do not overwrite each other's change; the order, the waiting mark and the hold time of event deliveries, with new indexes, so that a backlog does not slow them down; an index over messages that makes unread counts cheap; and a view of who takes part in which Project, for the channel list). It is one transaction: if it fails or the database stops half way, nothing has changed, and v0.7.0 starts again on the same volumes.
3. **Search deliveries that were given up on:** run `admin-cli search-status`; if any are `DEAD`, run `admin-cli events-retry --consumer search` once.
4. **API and MCP clients:** read the changes in the [changelog](../CHANGELOG.md) before you upgrade. A JSON write with a field the operation does not have is now refused with `400 validation`; it used to be dropped.
5. **Old internal records** (delivered event records, idempotency records, ended sessions) are now removed by the server, starting a minute after it starts and then hourly; see [Configuration](configuration.md) for how long they are kept.
6. **Check:** core-api answers `/readyz`; open a Project, a Doc and a channel; `docker compose logs db-setup` shows the migration applied.

**Going back is a restore, never a downgrade.** There is no down migration: restore the backup taken before the upgrade (PostgreSQL **and** the file store) and start the v0.7.0 directory. The v0.7.0 images do not run on the upgraded database: their `db-setup` stops with "migration 11 was previously applied but is missing in the resolved migrations", so core-api is not started; what was written since the backup is lost. Do not start the v0.7.0 `core-api` by hand (`--no-deps`) on the upgraded database: it starts and accepts writes, but the search index, the Inbox and notifications are no longer updated. A backup made after the upgrade restores only into v0.7.1.

### From v0.6.1 to v0.7.0

v0.7.0 adds permanent deletion and an opt-in clean-up of the Project and channel trash, a trash for Docs, one Archive and trash screen, deletion of canceled Milestones and unused Sprints, whom to ask for a Project you cannot enter, a PDF viewer and more (see the [changelog](../CHANGELOG.md#070)). The upgrade is an ordinary one: no setting is required and nothing is converted or deleted.

1. **Back up first** with `scripts/backup.sh --pause` ([Backup](#backup)) and keep the backup until you have checked the result.
2. **Bring the new version up** (`docker compose up -d --build` from a checkout of the release tag, or the ZIP's *Upgrade* steps). `db-setup` runs `admin-cli migrate`, which applies the one migration `0010_after_v0_6_1.sql`: the trash clean-up setting and retired ticket prefixes, the Sprint deletion marker, the Doc trash columns (pages deleted before are put in trash batches) and the automation reason `TARGET_ARCHIVED`.
3. **The tags of the PostgreSQL and object store images** do not change. The PostgreSQL image is rebuilt under its tag with security fixes: `docker compose pull` fetches the current one, `up` alone keeps the one you have.
4. **The clean-up of the trash is off.** A Workspace owner or admin turns it on under Settings › Automatic trash clean-up (30 days when turned on). Tickets keep `PENFII_TRASH_RETENTION_DAYS`; Docs are never removed automatically.
5. **MCP clients** must send `markdown` or `plain`: `{"format": "richtext", ...}` is refused with `content_format_removed`.
6. **Check:** core-api answers `/readyz`; open a Project, a Doc and a channel; `docker compose logs db-setup` shows the migration applied.

**Going back is a restore, never a downgrade.** There is no down migration: restore the backup taken before the upgrade (PostgreSQL **and** the file store) and start the v0.6.1 directory. The v0.6.1 images do not run on the upgraded database: their `db-setup` stops with "migration 10 was previously applied but is missing in the resolved migrations", so core-api is not started; what was written since the backup is lost. A backup made after the upgrade restores only into v0.7.0.

### From v0.6.0 to v0.6.1

v0.6.1 adds archiving and a trash for Projects and channels, Recent visits, ticket templates, label groups and MCP Resources (see the [changelog](../CHANGELOG.md#061)). The upgrade is an ordinary one: no setting is required and nothing is converted.

1. **Back up first** with `scripts/backup.sh --pause` ([Backup](#backup)) and keep the backup until you have checked the result.
2. **Bring the new version up** (`docker compose up -d --build` from a checkout of the release tag, or the ZIP's *Upgrade* steps). `db-setup` runs `admin-cli migrate`, which applies migration `0009_after_v0_6_0.sql`: the archive and trash columns of Projects and channels and their write guard, the Recent visits store (the Doc home's "opened" list, `doc_views`, becomes `recent_visits`; existing rows are kept as Doc visits), ticket templates, label groups and the per-person access version.
3. **The object store image** moves to `pgsty/silo:RELEASE.2026-12-16T00-00-00Z` with the same volume, bucket and app account; it is pulled on the first `up`. PostgreSQL stays `postgres:17.12-bookworm`.
4. **Your own reverse proxy**, if you have one in front of the web container, must not buffer or compress `/mcp` (see [The MCP gateway](#the-mcp-gateway-optional)); the bundled web container no longer compresses it.
5. **Check:** core-api answers `/readyz`; open a Project, a Doc and a channel; `docker compose logs db-setup` shows the migration applied.

**Going back is a restore, never a downgrade.** There is no down migration: restore the backup taken before the upgrade (PostgreSQL **and** the file store) and start the v0.6.0 directory. The v0.6.0 images do not run on the upgraded database: their `db-setup` stops with "migration 9 was previously applied but is missing in the resolved migrations", so core-api is not started; what was written since the backup is lost. A backup made after the upgrade restores only into v0.6.1.

If you ran a commit of the default branch between v0.6.0 and v0.6.1 that had a migration `0010_share_scope_one_query.sql`, nothing more is needed: v0.6.1's `admin-cli migrate` records its 0009 and 0010 as the one 0009 of the release (it applies nothing again; the schema is the same) and says so in its output.

### From v0.5.4 to v0.6.0

v0.6.0 stores every text people write (Ticket descriptions and comments, chat messages, Doc pages, versions, templates, Doc comments, drafts) as Markdown instead of rich-text JSON, removes live co-editing of Doc pages, and drops the old JSON storage (see the [changelog](../CHANGELOG.md#060) and [Markdown in the API](api.md#markdown)). Existing text is converted during the upgrade.

**Take a consistent backup first, and keep it until you have checked the result.** This release rewrites the stored form of every body, and from the first start new text is written only as Markdown, which v0.5.4 cannot read. There is no down migration, and the last step of the upgrade deletes the old JSON columns: the only way back is to restore the backup taken before the upgrade (PostgreSQL and the file store), which loses what was written since. Run `scripts/backup.sh --pause` ([Backup](#backup)) and rehearse it if you have not ([Restore rehearsal](#restore-rehearsal)) before you start.

1. **Let live co-editing save (with v0.5.4).** The conversion refuses to run while a Doc page has live edits that were never saved to the page (it converts nothing and prints the page ids, see below). Before you stop the old version, run v0.5.4's own `admin-cli docs-collab-status` (v0.6.0 no longer has it): a page with a `lag` above 0 holds co-editing changes not yet saved; they are saved a few seconds after the last edit (`PENFII_DOC_MATERIALIZE_MAX_WAIT_MS`, 15 seconds by default) while the page is open, so ask people to leave their pages, wait, and look again.
2. **Back up, then bring the new version up** as in every upgrade (`docker compose up -d --build` from a checkout of the release tag, or the ZIP's *Upgrade* steps). `db-setup` runs `admin-cli migrate`, which applies the SQL migrations with the owner's credential and then **converts the bodies still stored as JSON**: Docs, versions, templates and Doc comments, Tickets, Ticket comments and revisions, messages and message versions, and drafts and draft conflicts. The step works in batches (500 rows), changes nothing else (no revision number, version number, timestamp, event or notification), and is safe to repeat: a row is converted only while it has no Markdown yet, so a run that stopped resumes where it stopped and a second run changes nothing. **Only after a complete conversion in the same run**, `migrate` rebuilds the Doc back-references from the Markdown and then drops the old JSON body columns and the co-editing tables of v0.5.4 in one transaction; when anything is left unconverted it drops nothing.
3. **Read the report.** `migrate` prints `markdown: <table>: <n> converted` per table, and `markdown: expression not kept: <kind> xN` for what Markdown cannot say and the conversion dropped (text and background colour, underline, alignment, cell merging and widths, emphasis CommonMark cannot show at that place, an unknown node's kind, and the like): these are counts, not errors. When it prints `markdown: N pages have co-editing changes that were never saved to the page; nothing was converted: <ids>`, or `markdown: N rows could not be converted (first 200):` followed by `<table> <key>: <reason>`, it ends with `migrate: the Markdown conversion is incomplete` and a non-zero status, so `db-setup` fails and core-api does not start. The service also checks at start-up that no body is left without Markdown and refuses to serve otherwise (`some bodies are not converted to Markdown yet (...): run admin-cli migrate`), so a partly converted database is never served. Fix the cause (save the pages, or read the failing row) and run `docker compose run --rm db-setup` or `admin-cli migrate` again; it continues with what is left.
4. **`admin-cli convert-markdown [--batch N]`** runs only the conversion step, with the runtime credential, for the case where the SQL migrations are already applied (it prints the same report and exits non-zero when anything is left). `migrate` runs it by itself; you normally never call it.
5. **Search is rebuilt once, automatically.** The search mapping changed (version 3), so core-api rebuilds every index in the background after it starts; the old index keeps answering until the new one is promoted. `admin-cli search-status` shows the progress and `admin-cli search-reindex` starts it by hand. Excerpts in search results are now derived from the Markdown text.
6. **Settings:** `PENFII_DOC_COLLAB_*` and `PENFII_DOC_MATERIALIZE_*` are no longer read; one that is still set is ignored.
7. **Check:** open a Doc page, a Ticket with a description and comments, and a channel's history; look at `docker compose logs db-setup` for the report.

What changes for callers:

- **HTTP API clients** must use `bodyMd`, `descriptionMd` and `contentMd`; a request with the old `body`, `description` or `content` is refused with `400 content_field_renamed` and a hint. No answer carries both. See [Markdown in the API](api.md#markdown).
- **MCP clients** keep the tool names. Every text input is `{"format": "markdown" | "plain", "value": "..."}`; a bare string is refused with `content_format_required` (it used to be read as plain text). `{"format": "richtext", ...}` is still accepted until v0.7, converted with a `richtext_deprecated` warning. Reads return Markdown in `description`, `body` and `content` with `format` and `contentVersion: 2`. `doc_blocks_edit` answers `tool_replaced` (use `doc_text_edit`), and `doc_get` with `representation` `richtext` or `block` answers `representation_removed` (`markdown`, the default, and `metadata` remain). Ask the owners of connectors to update them before the upgrade; the tool catalog fingerprint changes, so clients should refresh their cached tool list. See [MCP tools](mcp-tools.md).
- **Incoming webhooks** keep `text` and `format`. Plain text is now stored escaped, so it shows exactly as sent; a Markdown post that names a Ticket, Doc, record or file is refused with `422`. Nothing has to change for a sender that posted plain text or ordinary Markdown.
- **Browser drafts** kept by an older version are converted by the new web client when the person opens them (`POST /v1/markdown/convert`); a person who still has an old page open gets `content_field_renamed` on the next save and keeps their text in the browser, then reloads.
- **Automation rules** keep their meaning: the text of a message or comment action is literal unless its params say `"format": "markdown"` (`plain` is the default), and a variable filled into the text is escaped either way.
- **Going back:** after `migrate` completed, only the backup taken before the upgrade restores v0.5.4: restore it and start the v0.5.4 directory.

#### Checks before, during and after the upgrade of a large installation

The upgrade, a failed or interrupted conversion, a second `migrate` and both kinds of restore were rehearsed on **synthetic v0.5.4 data at a recorded scale** with `scripts/upgrade/scale.py` (fixed seed, disposable PostgreSQL, OpenSearch and object store on loopback, no mail, no deploy; see [Rehearsing it yourself](#rehearsing-it-yourself)). It is evidence for how the procedure behaves, not a validation of your data: run the same checks on a restored copy of your own backup first.

**Measured at the `full` profile** (12 Projects, 20,000 Doc pages, 4,000 Doc versions, 20,000 Doc comments, 20,000 Tickets with 7,000 edits and 40,000 comments, 100,000 chat messages, 1,514 files of 360 MB, 300,000 webhook receipts; 1.9 million rows in 61 tables, database 915 MB; one 32-core machine, PostgreSQL 17.12 in a container with 2 GB of shared buffers, a release build of `admin-cli`):

| Step | Time | Notes |
| --- | --- | --- |
| `scripts/backup.sh --pause` (dump, hashing every object, archive) | 20 to 33 s | writes are paused for this long; 150 MB dump |
| `admin-cli migrate` (SQL migration 0008, conversion, drop of the old columns) | 24 to 26 s | database about 900 -> 1,115 MB, 0.5 to 0.6 GB of WAL, PostgreSQL container peak 2.3 GiB, `admin-cli` itself 9 MiB |
| a second `migrate` | 1 s | changes nothing in any table |
| `admin-cli search-reindex` (every kind) | 25 s | core-api does it by itself after start; the old index answers meanwhile |
| core-api ready after the upgrade | 0.2 s | the first sweep of webhook receipts starts 30 s after start |
| restore of the pre-upgrade backup into v0.5.4, or of a v0.6 backup | 10 to 14 s (database) | file store restored separately |
| the permission gate triggers alone (measured before they became a section of migration 0008) | under 0.1 s | two writers (a permission table, Tickets) saw no wait longer than 10 ms |

Size your own window from these only as an order of magnitude: the numbers scale with the amount of text (`doc_pages`, `messages`, `tickets`, their revisions) and with the disk. Plan for the database to grow by about a quarter during the upgrade (both columns exist until the last step) and for WAL of about half the database size.

**Before you start (stop if any answer is no):**

1. A backup made with `scripts/backup.sh --pause` is complete (`backup_class consistent`, `SHA256SUMS`), is **outside** the install, and a [restore rehearsal](#restore-rehearsal) of it has passed on this machine. The backup scope is the PostgreSQL dump **and** the file store archive from the same moment; a database restored without its file store starts and reads, but every file download fails (checked), and an archive whose checksum no longer matches must not be used.
2. Free disk: at least the size of the database plus its WAL (about 1.5 times the database), on the volume of PostgreSQL, plus room for the backup.
3. People have left their Doc pages and `admin-cli docs-collab-status` of v0.5.4 shows no `lag` (step 1 above).
4. Nothing else writes while `migrate` runs: stop core-api (and any separate writer) first. A writer that holds a transaction on `tickets` or on a permission table makes migration 0008 wait for it (and, behind it, the other writers; the runtime role's `lock_timeout` of 5 s cancels them with an error): a 20 s open transaction made `migrate` wait 18 s in the rehearsal.
5. You know who may run the Doc tree repair and the checks below, and you have a test account for them.

**If the upgrade fails or is interrupted, stop and read the report; do not delete anything.** Rehearsed: bodies that cannot be converted are listed by table and id, `migrate` stops without dropping a column (the old JSON stays untouched) and core-api refuses to start (`some bodies are not converted to Markdown yet`); after the cause is fixed, the same `migrate` finishes and the result is identical to an upgrade that never failed. A `migrate` killed in the middle of the conversion (SIGKILL at 2,500 of 100,006 messages) leaves the old columns in place, and the next run converts exactly the rest. Never delete the old columns or the backup by hand.

**Going back is a restore, never a downgrade.** Restore the backup taken before the upgrade (database **and** file store) and start the v0.5.4 directory. **Do not start the v0.5.4 image on the upgraded database:** it starts and reports ready, but every Doc and Ticket read answers `500`. A backup made after the upgrade (v0.6 line) restores into this version: its `migrate` is a no-op.

**After the upgrade, and after every restore, check:** core-api answers `/readyz`; a Doc, a Ticket with description and comments and a channel's history read as Markdown; a new comment and a new message can be written; search finds text you know (`admin-cli search-status` all `READY`; after a restore run `admin-cli search-reindex`, the index is not part of the backup); a back-reference (`@` mention) of a Ticket lists its Doc; an existing file downloads with the same SHA-256; a person who may not read a restricted Doc gets `404`.

**Right after a restore, run `ANALYZE`.** A dump carries no planner statistics, and PostgreSQL then plans every query as if each table held one row until autovacuum has analyzed it (within about a minute) or you run `ANALYZE`. On the restored `full` database (20,000 Tickets) this made the first Ticket reads answer `500` (the 30 s statement timeout) in earlier builds: the query that counts a Ticket's blockers was planned as a nested loop over two full index scans of `tickets`. That query is now written so that its work is bounded by the Ticket's own dependencies whatever the estimates are (the restored `full` database answers every read with `200`, with and without `ANALYZE`), but other queries can still be planned badly on a database without statistics, so `ANALYZE` stays the last step of every restore. `scripts/restore-rehearsal.sh restore` runs it for you. If you load a dump yourself (a restore onto a fresh stack), run `docker compose exec postgres psql -U penfii -d penfii -c ANALYZE` after provisioning the roles and loading the dump, before people sign in; it takes about 4 s at this size. A small database does not show the difference.

**Doc pages of two Projects in one tree.** Older data can have a Doc page below a parent that belongs to another Project. They are listed and repaired through the API (a Doc manager; the Docs screen uses the same calls), not by `admin-cli`:

- `GET /v1/workspaces/{id}/docs/project-conflicts` lists every page whose Project differs from its parent's.
- `POST /v1/docs/{id}/project-conflict-repair` with `{"parentId": "<the listed parent>", "action": "ADOPT_PARENT_PROJECT" | "DETACH"}` repairs one page and the pages below it follow. `ADOPT_PARENT_PROJECT` is refused with `422 doc_project_explicit` for a page that has a Project of its own (detach it instead); a repair whose parent changed since the list is refused with `409 doc_project_conflict_changed`, so list again; running it twice is refused the same way and changes nothing.
- A repair changes the Project (and the sharing scope that follows it) of the page and the pages below it, and nothing else: text, title, revision, participants and versions are unchanged (checked).
- At the `full` profile (200 mixed trees, 1,680 conflicting pages) the list took 0.15 s.

**Webhook receipts.** Receipts of incoming webhooks are kept 7 days and removed by core-api: the first pass 30 s after start, then hourly, at most 100,000 per pass, oldest first, in batches of 1,000. With 150,000 expired and 150,000 unexpired receipts, two passes (after two starts) removed exactly the expired ones, took about 2 s of deletes each, never touched an unexpired receipt or any other command, and a ticket-comment writer running alongside saw p95 10 to 17 ms with no error. A retry of a delivery whose receipt is still there returns the first result; after the sweep it is a new delivery (the documented behavior). A further start removes nothing.

#### Rehearsing it yourself

`scripts/upgrade/scale.py` builds a disposable v0.5.4 system from a fixed seed (`--profile smoke|mid|full`, `--seed N`), upgrades it with the candidate build and checks, by row fingerprints (not counts), that every pre-existing column of every table is byte-identical except the converted bodies, that every body keeps its text, that files are byte-identical, and that a second `migrate`, both restores and the failure cases behave as described above. It needs a PostgreSQL superuser on loopback, an OpenSearch on loopback and two build directories; read its header for the arguments. It never touches a deployment and removes only what it created. The smaller `scripts/upgrade/v054.py` is the quick regression of the same upgrade.

### From v0.5.3 to v0.5.4

v0.5.4 writes a new Ticket's description in the Docs editor, explains on the Notifications settings why push cannot be used on a device, finishes uploads without a copy under a database lock, ships a consistent backup and a restore rehearsal in the release ZIP, and moves PostgreSQL and the object store to newer images (see the [changelog](../CHANGELOG.md#054)). Back up first with `scripts/backup.sh --pause` ([Backup](#backup)), then check out `v0.5.4` and run `docker compose up -d --build` with the same `docker/.env`, or unpack the release ZIP and follow its *Upgrade* steps (`docker compose pull && docker compose up -d`).

- **Images:** PostgreSQL moves from `postgres:17.11-bookworm` to `postgres:17.12-bookworm` and the object store from `pgsty/silo:RELEASE.2026-09-16T00-00-00Z` to `pgsty/silo:RELEASE.2026-12-07T07-00-00Z`. Both are pulled on the first start. PostgreSQL keeps its major version (17), so the data directory is used as it is; the image stays on Debian bookworm, whose glibc collation version is unchanged, so no index has to be rebuilt. The object store keeps its volume, bucket and app account.
- **Database, settings and search:** no migration, no new or changed setting, and no index is rebuilt.
- **Uploads:** an upload's write to object storage now gets 2 minutes plus one second per 64 KiB ([Configuration](configuration.md#files)). Nothing has to be set.
- **Going back:** nothing was migrated, so v0.5.3 starts on the same database and volumes. Bring the v0.5.4 directory down (no `-v`) and start the v0.5.3 one. PostgreSQL minor releases of one major version read each other's data directory, and the September object-store release read objects written by the December one in a check. Keep the pre-upgrade backup as the fallback.

### From v0.5.2 to v0.5.3

v0.5.3 adds large-file transfer links, block edits and Markdown tables and pictures for Docs over MCP, retry-safe creation, a catalog fingerprint and request ids for diagnosing a failed MCP call, server-made invitation links, and fixes (see the [changelog](../CHANGELOG.md#053)). Nothing new is required: back up ([Backup](#backup)), then check out `v0.5.3` and run `docker compose up -d --build` with the same `docker/.env`, or unpack the release ZIP and follow its *Upgrade* steps.

- **Database:** one migration, `0007_after_v0_5_2.sql`, is applied by `db-setup` on the first start, in one transaction. It only adds the table `file_transfers` (the short-lived credentials of MCP file transfers; only a hash of each secret is stored); no existing row is changed.
- **HTTPS and invitations:** an invitation link is made by the server from `PENFII_PUBLIC_URL`. With a missing, loopback or plain-HTTP address the invitation has no link and no mail is sent, so set `PENFII_PUBLIC_URL` to the `https://` address people open before you invite anyone ([Supported ways to open Penfii](#supported-ways-to-open-penfii-secure-context)). The default `http://localhost:8080` install keeps working for the person at that machine. MCP clients keep the rule `https://` or loopback only.
- **MCP clients:** the tool catalog grew (`file_upload_start`, `file_status`, `file_download_link`, `doc_blocks_edit`) and carries `_meta["penfii/catalogVersion"]`; a client that cached the list should refresh it. Existing connections keep their scopes; a new tool that needs a scope the connection lacks asks the person again. The transfer credential adds no scope.
- **Settings:** `PENFII_MCP_SMALL_FILE_MAX_BYTES` (256 KiB) and `PENFII_DIAG_CLIENT_INFO` (off) are optional; see [Configuration](configuration.md).
- **Search:** no index is rebuilt.
- **Going back:** there is no down migration. v0.5.2's `db-setup` stops on a database that holds migration 0007, so the v0.5.2 Compose file does not start on it. The only supported way back is restoring the backup taken before the upgrade (PostgreSQL and the file store), which loses everything written since the upgrade.

### From v0.5.1 to v0.5.2

v0.5.2 adds `@` references to Tickets and Docs, links a Ticket made from chat to its message, pages the archive and the trash, finds files of Doc pages in search and fixes downloads, old messages, tablets and co-editing (see the [changelog](../CHANGELOG.md#052)). Nothing new is required: back up ([Backup](#backup)), then check out `v0.5.2` and run `docker compose up -d --build` with the same `docker/.env`, or, for an installation from the release ZIP, unpack the v0.5.2 ZIP and follow its upgrade steps ([Install from the release zip](#install-from-the-release-zip)). Coming from v0.5.0 or older, read the sections below as well.

- **Database:** one migration, `0006_after_v0_5_1.sql`, is applied by `db-setup` on the first start, in one transaction. It only adds the table `ticket_origins` (where a Ticket made from chat came from); no existing row is changed, and Tickets made before it have no origin.
- **Search:** core-api rebuilds the file index once in the background, so that files already placed in Doc pages and on Doc comments are found. Search keeps answering from the old file index until the new one is ready; OpenSearch needs room for both meanwhile. The other kinds are not rebuilt. `admin-cli search-status` shows when `file` is `READY` again.
- **Settings:** `PENFII_DOC_COLLAB_ROOM_QUEUE_BYTES` and `PENFII_DOC_COLLAB_CONNECTION_QUEUE_BYTES` are optional (8 MiB and 4 MiB; see [Configuration](configuration.md)). Both must be at least `PENFII_DOC_COLLAB_MAX_UPDATE_BYTES`; the Compose files pass none of the three, so only an installation that raised it above 4 MiB through its own override has to raise the queue sizes too, or core-api stops at start and names the setting.
- **Going back:** there is no down migration. v0.5.1's `db-setup` stops on a database that holds migration 0006, so v0.5.1 does not start on it. The only way back is restoring the backup taken before the upgrade (PostgreSQL and the file store), which loses everything written since the upgrade; then run `docker compose run --rm admin-cli search-reindex` so that search matches the restored data.

### From v0.5.0 to v0.5.1

v0.5.1 completes Favorites: channels, DMs, Docs, Teams and saved Views can be starred where they are, and *Saved* keeps one order (see the [changelog](../CHANGELOG.md#051)). Nothing new is required: back up ([Backup](#backup)), then check out `v0.5.1` and run `docker compose up -d --build` with the same `docker/.env`, or, for an installation from the release ZIP, unpack the v0.5.1 ZIP and follow its upgrade steps ([Install from the release zip](#install-from-the-release-zip)). Coming from v0.4.1 or older, read the sections below as well.

- **Database:** one migration, `0005_after_v0_5_0.sql`, is applied by `db-setup` on the first start, in one transaction. It only widens the check on `favorites.kind` to allow `DM` and `DOC`; no row is changed, and existing Favorites keep their folders and order.
- **Going back:** there is no down migration. v0.5.0's `db-setup` stops on a database that holds migration 0005, so v0.5.0 does not start on it, and v0.5.0 cannot list the Favorites of anyone who has a DM or Doc Favorite. The only way back is restoring the backup taken before the upgrade (PostgreSQL and the file store), which loses everything written since the upgrade.

### From v0.4.1 to v0.5.0

v0.5.0 adds sign-in conveniences (*Keep me signed in*), Doc full width, live Doc page updates, the rich text comment editor and Markdown input for MCP (see the [changelog](../CHANGELOG.md#050)). Nothing new is required: back up ([Backup](#backup)), then check out `v0.5.0` and run `docker compose up -d --build` with the same `docker/.env`, or, for an installation from the release ZIP, unpack the v0.5.0 ZIP and follow its upgrade steps ([Install from the release zip](#install-from-the-release-zip)). Coming from v0.4.0 or older, read the sections below as well.

- **Database:** one migration, `0004_after_v0_4_1.sql`, is applied by `db-setup` on the first start, in one transaction. It only adds columns (long sessions on `sessions` and `auth_attempts`, *Full width* on `doc_pages`) with defaults that keep existing rows as they were; people who are signed in stay signed in. There is no down migration: v0.4.1's `db-setup` stops on the upgraded database (it does not know migration 4), so going back means restoring the backup.
- **Settings:** `PENFII_LONG_SESSION_ENABLED`, `PENFII_LONG_SESSION_MAX_AGE_SECONDS` and `PENFII_LONG_SESSION_IDLE_SECONDS` are optional (on, 30 days, 7 days without activity). Set `PENFII_LONG_SESSION_ENABLED=0` to keep every sign-in an ordinary session. See [Long sessions](configuration.md#long-sessions).
- **OpenSearch:** the image no longer has the security plugin and the other plugins Penfii does not use, so it has no authentication or TLS at all. Keep it on the internal `data` network, as the Compose files do. The data volume carries over unchanged; indices that the removed plugins made stay unused. If you run your own OpenSearch, nothing changes.

### From v0.4.0 to v0.4.1

v0.4.1 widens the MCP gateway (see the [changelog](../CHANGELOG.md#041)). It has no database migration and no new or changed setting: back up ([Backup](#backup)), check out `v0.4.1` and run `docker compose up -d --build` with the same `docker/.env`. An existing MCP connection keeps its scopes; a client that wants the new tools asks for the new scopes and the person approves them again. Coming from v0.3.1 or older, read the next section too.

### From v0.2.0, v0.2.1, v0.2.2, v0.3.0 or v0.3.1 to v0.4.0

v0.4.0 is a security release and, unlike the 0.3.x releases, it needs a few things from you. Read the [changelog](../CHANGELOG.md#040) entry first, back up ([Backup](#backup)), then check out `v0.4.0` and run `docker compose up -d --build` as above. In short:

- **Database:** one migration, `0003_after_v0_3_1.sql`, is applied by `db-setup` on the first start, in one transaction. It adds the tables for e-mail change and two-step verification and removes access that people removed from a workspace still held (Team, Project, Group and Doc roles, private channels). Your data is kept. There is no down migration: going back to v0.3.1 means restoring the backup. A development database that already ran the earlier split 0003 to 0007 is recognised and rewritten to 1, 2, 3 without running them again.
- **Compose:** the file changed (networks, non-root and read-only containers, `minio-setup`, web on port 8080 inside). Follow [Upgrading to the hardened Compose file](#upgrading-to-the-hardened-compose-file): run `docker compose down` (no `-v`) once before `up -d --build` so the new networks are created.
- **Reverse proxy on another machine:** add it to `PENFII_TRUSTED_PROXIES` (and `PENFII_EDGE_PROXIES`) before you upgrade, or every visitor is counted as one address. See [Network and TLS](#network-and-tls).
- **Settings:** nothing new is required. `PENFII_S3_APP_ACCESS_KEY` and `PENFII_S3_APP_SECRET_KEY` ([Object storage access key](#object-storage-access-key)) and `PENFII_MFA_ENCRYPTION_KEY` ([Configuration](configuration.md)) are optional. If you set the MFA key, keep a copy elsewhere: changing or losing it makes the two-step secrets sealed with it unreadable (`admin-cli user-mfa-reset` recovers an account).
- **Behaviour that people notice:** a new e-mail address is confirmed from that address first (without SMTP it cannot be changed in the profile, use `admin-cli user-set-email`); an existing account accepts an invitation only while signed in to it; a password change ends the other devices and a reset ends every session.

### From v0.2.0, v0.2.1, v0.2.2 or v0.3.0 to v0.3.1

v0.2.1 and v0.2.2 fix defects, v0.3.0 adds features, and v0.3.1 fixes search recovery and improves English matching. None of them has a database migration or a new or changed setting: check out `v0.3.1` and run `docker compose up -d --build` as above, with the same `docker/.env`. `db-setup` finds the schema current and core-api starts on the v0.2.0 database. Coming from v0.1.0, follow the section below first.

v0.3.1 changes how search analyzes text (search mapping version 2). On its first start, core-api builds every search index again from PostgreSQL in the background. Search keeps answering from the old indices until each new one is ready, so nothing has to be done by hand. Until each kind is rebuilt, OpenSearch needs room for the new index next to the current one (and next to a previous generation, if an earlier rebuild left one); after the switch the current index is kept as the previous generation and anything older is removed. `admin-cli search-status` shows when every kind is `READY` again. To check a backup before or after upgrading, see the [restore rehearsal](#restore-rehearsal).

### Upgrading to the hardened Compose file

The Compose file of v0.4.0 and later runs core-api and web as non-root users on read-only file systems, drops Linux capabilities, splits the network in two (`frontend` for web and core-api, an `internal` `data` network for PostgreSQL, OpenSearch and MinIO), pins the `frontend` range, and moves bucket creation and the MinIO account setup to a one-shot `minio-setup` service (see [Object storage access key](#object-storage-access-key)). Your data volumes, `.env`, URL and port do not change. Nothing new is required in `.env`.

1. Back up ([Backup](#backup)) and check out the release.
2. `cd docker && docker compose up -d --build`. Compose creates the two new networks and re-creates every container; the volumes are kept. The old `<project>_default` network stays behind until you remove it (`docker network rm penfii_default`, once nothing is attached).
3. Check `docker compose ps` (everything `healthy`, `minio-setup` and `db-setup` exited with 0), open Penfii, and download a file.

What can need your attention:

- **The web container listens on 8080 inside** (it runs as a non-root user and cannot bind port 80). The published address does not change: `PENFII_HTTP_PORT` still maps to it, and a reverse proxy that talks to the host port is unaffected. Only something that connected to port 80 of the container itself, or an override file that maps to container port 80, must be changed to 8080.
- **The `frontend` network has a fixed range**, `172.29.240.0/24`. If it overlaps a network of yours (a VPN, a LAN route), compose says `Pool overlaps` and does not start: set `PENFII_FRONTEND_SUBNET` in `.env` to a free range. Changing it later needs the network removed (`docker compose down` keeps the volumes), because Docker does not change the range of a network that exists. A second stack on the same host (the [restore rehearsal](#restore-rehearsal) does this) needs a different range.
- **Reverse proxy on another machine: add it to `PENFII_TRUSTED_PROXIES` before you upgrade.** The variable now defaults to the frontend range, not to all private ranges: core-api believes `X-Forwarded-For` from the web container only, and the web container passes on the address it was reached from. A proxy on the same host as Penfii reaches the web container through Docker's gateway on that range and keeps working, and so do people who open the web container directly (`PENFII_HTTP_BIND=0.0.0.0` on a LAN, no proxy). A proxy on **another** machine (`192.168.1.20` on your LAN, say) is not trusted any more: every visitor then appears to come from that proxy's address, so they share one sign-in throttle (one person's failed attempts can lock out everyone) and the audit log records the proxy's address. Add it, keeping the frontend range, for example `PENFII_TRUSTED_PROXIES=172.29.240.0/24,192.168.1.20` (use your `PENFII_FRONTEND_SUBNET` if you changed it). core-api logs a warning naming the address and `PENFII_TRUSTED_PROXIES` the first time it sees such a proxy. If you set the variable yourself, nothing changes; a proxy with a public address goes in both `PENFII_EDGE_PROXIES` and `PENFII_TRUSTED_PROXIES`, as before.
- Anything you attached to the old single Compose network by hand (a monitoring agent, a `psql` container) can no longer reach PostgreSQL, OpenSearch or MinIO from the `frontend` network. For `psql` use `docker compose exec postgres psql -U penfii penfii`; the other services are meant to be reached through core-api only.
- **Rolling back:** run `docker compose down` (no `-v`) while the new release is still checked out, so its networks are removed, then check out the previous release and run `docker compose up -d --build`. The data volumes are untouched, the older Compose file simply does not have the networks and `minio-setup`, and core-api goes back to the root key pair. Extra settings in `.env` are ignored by the older file. The MinIO app account stays in the volume, unused and harmless; to remove it see below.

### Object storage access key

core-api is the only program that uses the file store, and until now it used MinIO's root account to do it. The `minio-setup` service (run on every `docker compose up`, with the root key pair, before core-api starts) now makes the bucket `penfii` and, when you give it `PENFII_S3_APP_ACCESS_KEY` and `PENFII_S3_APP_SECRET_KEY`, an account that may only list the bucket and read, write and delete objects in it. core-api then connects as that account: it cannot create or delete buckets, read other buckets or use MinIO's admin API, and the root key pair stays out of core-api's environment. core-api no longer creates the bucket itself under Compose (`PENFII_S3_ENSURE_BUCKET=0`).

- **New installation:** `.env.example` already has both lines (replace `CHANGE_ME`; 8 or more characters, different from the root pair, letters and digits).
- **Existing installation:** nothing breaks if you do nothing. With no app key pair, core-api keeps using the root key pair, and `minio-setup` prints a warning in `docker compose logs minio-setup` on every start. To move over, add two lines to `.env` and run `docker compose up -d`:

  ```sh
  PENFII_S3_APP_ACCESS_KEY=<8+ letters and digits, not the root key>
  PENFII_S3_APP_SECRET_KEY=<8+ letters and digits>
  ```

  `minio-setup` makes the account, attaches the policy and core-api is re-created with the new key pair; uploaded files stay where they are (they belong to the bucket, not to an account). Check by downloading and uploading a file. Set both or neither: with one of them `minio-setup` fails and core-api does not start, so a typo is not silently ignored. It fails the same way while either value is still `CHANGE_ME`, and when the app key equals the root key but the secrets differ.
- **Roll back:** delete the two lines and run `docker compose up -d` again. core-api uses the root key pair again; the account stays in MinIO, harmless. To remove it too: `docker compose run --rm --no-deps minio-setup mc admin user rm local <the app key>` (`minio-setup` followed by `mc ...` runs that one mc command with the root key pair as the alias `local`; no secret goes on a command line).
- **Change the secret:** edit the value and run `docker compose up -d`; `minio-setup` sets the new secret and core-api restarts with it.
- **Rename the app account:** set the new name in `PENFII_S3_APP_ACCESS_KEY` and run `docker compose up -d`; `minio-setup` makes the new account and core-api switches to it. The old account is not removed by itself and still has the bucket policy, so remove it once core-api works with the new one: `docker compose run --rm --no-deps minio-setup mc admin user rm local <the old app key>`.
- The accounts live in the file store volume, so the file backup carries them and a [restore rehearsal](#restore-rehearsal) checks that they came back. A backup made before the app account existed restores fine: `minio-setup` makes it again from `.env`.
- Changing the **root** key pair of an existing MinIO volume is a separate operation (the volume keeps the root account it was made with); change the password in MinIO first, then in `.env`. That, and doing this on a deployed machine, is yours to schedule; the Compose file does not do it for you.
- The image (`pgsty/silo`) is the one the Compose file already used; it ships the `mc` client the setup uses.

### From v0.1.0 to v0.2.0

v0.2.0 runs the database as two roles and adds the `db-setup` service, so `docker/.env` needs three more lines before the first `up`. The v0.1.0 database stays owned by `penfii`, the PostgreSQL user it was made with:

```sh
PENFII_DB_OWNER_USER=penfii
PENFII_DB_OWNER_PASSWORD=<the value of POSTGRES_PASSWORD>
PENFII_DB_RUNTIME_PASSWORD=<a new password, letters and digits only>
```

`db-setup` then makes the runtime role and applies migration `0002`, which keeps the data of v0.1.0 (see [Upgrading an installation that used one database role](#upgrading-an-installation-that-used-one-database-role)). Settings are checked strictly from v0.2.0 on: a value that is set but cannot be read stops core-api and `docker compose logs core-api` names it. The changelog lists what changed.

A database made by a development build between v0.1.0 and v0.2.0 (migration history `0001` to `0008`), or from before the schema was consolidated into `database/migrations/0001_initial.sql`, cannot be upgraded in place and has to be recreated.

## Stopping and removing

```sh
docker compose down        # stop and remove the containers; the volumes stay
docker compose down -v     # ALSO erases the volumes: all data is lost
```

## Your own PostgreSQL, S3 or OpenSearch

core-api takes all three through environment variables (`DATABASE_URL`, `PENFII_S3_*`, `PENFII_OPENSEARCH_*`; see [Configuration](configuration.md)), so you can remove a service from the Compose file and point core-api at yours. That is not packaged or tested here. OpenSearch must have the `analysis-nori` plugin, and the S3 store must accept path-style requests (only MinIO is exercised).

## Troubleshooting

- `docker compose logs core-api` shows why the server did not start. It refuses to start on an invalid setting (for example a malformed `PENFII_TRUSTED_PROXIES`, or MCP enabled without a suitable `PENFII_PUBLIC_URL`) and names the variable.
- Search returns 503 or `/readyz` reports `degraded`: OpenSearch is down or unhealthy. Chat, projects and docs keep working. See [Operations](operations.md#search).
- Sign-in fails with `session_ttl_unconfigured` (or another `*_unconfigured` code): a required limit is missing from the server's environment.
