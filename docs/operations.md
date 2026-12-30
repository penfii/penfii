# Operations

Day-to-day tasks for someone who runs a Penfii instance. For installing and updating, see [Self-hosting](self-hosting.md); for settings, see [Configuration](configuration.md).

## `admin-cli`

`admin-cli` is the operator tool. `migrate` and `db-provision` use their own credentials, and `scrub-erased` and `erasures apply` use the owner's (`PENFII_MIGRATION_DATABASE_URL`). Every other command uses `DATABASE_URL` (the runtime role) and does not migrate; if the schema is behind this build, the command stops and tells you to migrate. With the Compose install, run it from `docker/`:

```sh
docker compose run --rm admin-cli <command> [options]
docker compose run --rm admin-cli --help
```

| Command | Purpose |
|---|---|
| `db-provision` | Create or update the owner role and the runtime role. Needs `PENFII_PROVISION_DATABASE_URL` (a credential that can create roles). Safe to run again. Does not move ownership of an existing installation |
| `migrate` | Apply pending migrations with `PENFII_MIGRATION_DATABASE_URL` (the owner). core-api never does this |
| `bootstrap` | Create the first account and its workspace (refuses when any user exists). Takes the password like `create-user` |
| `workspace-list` | List the workspaces with their ids, active member counts, how many of those accounts are disabled (`disabled=N`) and owners (a disabled owner is marked `(disabled)`) |
| `create-user --email (--password-stdin \| --password) --display-name --workspace <id> [--role]` | Create a new account and add it to an existing workspace (`--role` is `OWNER`, `ADMIN` or `MEMBER`, default `MEMBER`) |
| `workspace-add-member --email --workspace <id> [--role]` | Add an existing account to a workspace |
| `workspace-set-role --email --workspace <id> --role` | Change the role of an active member |
| `user-identities --email` | Show how an account can sign in (password, linked providers) |
| `user-mfa-reset --email` | Recovery for a person locked out of two-step verification (lost authenticator **and** recovery codes): turns it off and ends all web sessions and connected apps (OAuth/MCP grants) of the account. The person signs in with the password (or provider) and sets it up again. Asks for no secret and shows none. Written to the audit log (`user.mfa_reset`). `user-identities` shows `mfa=true` or `mfa=false` |
| `user-set-password --email [--password-stdin \| --password]` | Set a password and end all sessions and connected apps (OAuth/MCP grants) of the account. Written to the audit log |
| `user-set-email --email --new-email` | Change an account's e-mail address when the person cannot (the server sends no e-mail). The new address is **unverified**: the account signs in with it, but no password reset is mailed to it until the person confirms it from their account page (which needs e-mail on). Closes waiting e-mail changes and reset links and signs the account out on every device; connected apps stay. Written to the audit log |
| `user-disable --email`, `user-enable --email` | Disable or enable an account when no workspace owner can. Disabling ends its sessions and connected apps for good: enabling it again brings none of them back. Disabling lists the projects it leaves without an admin; it is never refused for that |
| `convert-markdown [--batch N]` | The data step of the Markdown release (`migrate` runs it by itself): converts bodies still stored as JSON to Markdown, in batches, safe to repeat. Prints a report and exits with an error when a row cannot be converted or Doc pages have unsaved co-editing changes. See [Self-hosting](self-hosting.md#from-v054-to-v060) |
| `scrub-erased [--apply] [--json]` | Count, and with `--apply` remove, the copies of erased content that earlier releases left behind. See [Deleted and erased content](#deleted-and-erased-content) |
| `erasures export` | Print what has been erased for good, as ids only, to keep apart from the backups |
| `erasures apply FILE [--apply] [--json]` | After a restore, erase the listed things again |
| `after-restore [--apply]` | After a restore, with core-api stopped: [move change numbers and revisions on](#numbers-after-a-restore), so that none from before the restore is given again (`restore.sh` does it). Without `--apply` it only counts |
| `end-sessions [--apply]` | After a restore, end every web session and its Push subscription, so that everybody signs in again and turns Push on again in each browser (`restore.sh` does it). Connected apps, passwords and members are not touched. Without `--apply` it only counts |
| `backup-record --ok\|--failed [--verified] [--offsite ok\|failed\|none]` | [Tell `doctor` about a backup another tool made](self-hosting.md#backups-made-by-another-tool) |
| `doctor [--json] [--timeout-seconds N]` | [Check everything](#doctor) and say what to do; reads only |
| `search-verify [--kind] [--repair]` | [Compare the search index with PostgreSQL document by document](#comparing-the-index-document-by-document); changes the index only with `--repair` |
| `search-status`, `search-reindex [--kind]` | Inspect or rebuild the search index. `search-status` exits with an error when something could not be read |
| `files-verify [--grace-hours N] [--json] [--list FILE\|-]` | [Compare the object store with PostgreSQL](#object-storage-and-postgresql); reports only |
| `storage-report [--json]` | [What the database and the files take](#storage-and-retention); reads only |
| `automation-missing-steps` | How many finished automation runs lack some of their steps (releases up to 0.7.2 could leave such runs after an interruption); reads only, nothing is run again |
| `events-dead`, `events-retry [--consumer \| --event \| --all]` | Inspect or retry event deliveries that were given up on |

### Two-step verification and backups

Authenticator secrets are encrypted (AES-256-GCM) with `PENFII_MFA_ENCRYPTION_KEY` when it is set, and otherwise with a random key stored in the database (`penfii.mfa_instance_key`). Recovery codes are stored only as hashes. What that means for backups:

- **Without `PENFII_MFA_ENCRYPTION_KEY`** the key is in the database, so a database dump or restore brings everything needed and nothing more has to be saved, but a stolen dump also holds the key next to the secrets. Treat the dump as sensitive either way (it holds every password hash and session record).
- **With `PENFII_MFA_ENCRYPTION_KEY`** the dump alone cannot open the secrets, and the key becomes **a secret you must back up separately** (the restore rehearsal's `source.env` copies your `.env`, which holds it). Secrets sealed under a key you no longer have cannot be read: those accounts fail closed (the password plus a recovery code still signs in; a code from the authenticator is refused and an error naming the account is logged) and the way out is `user-mfa-reset`. Setting the variable later does not lose anything: secrets already made keep opening with the database key, which stays in the database.
- The same instance key (through its own derived sub-key, never the key itself) signs the `penfii:restricted/…` placeholders that a person gets for text they may not fully read. Changing `PENFII_MFA_ENCRYPTION_KEY` or restoring a database with another key makes the placeholders of editors that are open fail with `422 restricted_token_invalid` on save; nothing is lost, and reading the page again issues new ones.
- Where to put that key, and how to encrypt a copy that leaves the machine: [Protecting backups and off-site copies](self-hosting.md#protecting-backups-and-off-site-copies).
- A person who restored an older backup may find their authenticator or recovery codes out of date with the backup's moment (codes spent after it come back, and a later setup is gone); they use a recovery code or the operator resets them.

People can reset their own password by e-mail only while the server sends e-mail ([E-mail](configuration.md#e-mail)); otherwise, and for an account that has no password, use `user-set-password`.

**Giving the password.** `bootstrap`, `create-user` and `user-set-password` read it without putting it on the command line, where it would stay in the shell history and show in the process list:

- `--password-stdin` reads one line from standard input (the line ending is dropped, everything else is kept). Use it in scripts: `printf '%s' "$PW" | docker compose run --rm -T admin-cli create-user --email ... --password-stdin ...` (`-T` lets compose pass the pipe on).
- With neither option, and a terminal on standard input, the command asks for the password without showing it and asks again to confirm. Without a terminal it fails instead of waiting.
- `--password <value>` still works but prints a warning to stderr; it is not recommended. It cannot be combined with `--password-stdin`.

Nothing here prints the password, not even in an error. The rules for a password (15 to 128 characters, not a known weak one) are the same.

### Adding people to a workspace

Find the workspace id with `workspace-list`, then:

- `create-user` makes a **new** account (its e-mail is taken as verified) and adds it to that workspace. It never makes a workspace; the only way to make one is `bootstrap`, on an empty instance. An e-mail that already has an account is refused: use `workspace-add-member` for it.
- `workspace-add-member` adds an **existing** account. A member who was removed earlier comes back as an active member with the role you give, not the role they had. A person who is already an active member is reported and left as they are (exit status 1); `workspace-set-role` changes a role. A disabled account is refused until you enable it with `user-enable`.
- `workspace-set-role` changes the role of an active member, for when no owner can do it in the web app. The last owner of a workspace cannot be changed to anything else.

These follow the same rules as accepting an invitation, and each change is written to the workspace's audit log as `member.joined` or `member.role_changed` with `via: admin-cli` and no acting person. Joining does not add the person to any team, project or channel. A person who comes back after being removed is a new member: removing a person takes away what was explicitly given to them in that workspace (their team and group memberships, their direct project roles, the Docs that were shared with them, and every channel membership, private and public), and a return restores none of it; the removal is audited with the counts (`member.removed`, field `revoked`). They keep what comes from what they did: the Docs they created stay theirs, their direct messages stay theirs, and everything they wrote stays. Nothing changes in other workspaces. A private channel has to be given to them again; a public one they read as anyone else does (the workspace-wide public channels can be read, and posting needs joining first). Access left over from a removal made by an earlier release is cleaned by the upgrade (`member.access_cleaned` in the audit log, one entry per person). Their rows as a workspace security auditor and as a channel content auditor in that workspace go as well. A Doc shared with a project or invited people that is left with no manager keeps its content and is recovered by a workspace owner or admin (see *Docs without a manager* below). A project that loses its last admin this way is named in the list of projects without an admin, with the former admin, and a workspace owner or admin recovers it as before. Messages, tickets, read positions, mutes, favorites and notification settings are kept.

## Doctor

```sh
docker compose run --rm --no-deps admin-cli doctor
```

`--no-deps` makes it work while PostgreSQL or core-api is down. It reads only, repairs nothing, and gives each check `--timeout-seconds` (10) on its own. Exit status: `0` nothing to do, `3` warnings, `4` failures, `1` the command could not run, `2` wrong usage, so a timer or a monitor can run it. `--json` prints every value with exact numbers. The output names no person, file or secret, so it can be pasted into a support request.

| Fault | Check | What to do |
|---|---|---|
| PostgreSQL does not answer | `database` fail | `docker compose ps postgres`, then its logs. The checks that need it say `SKIP` |
| Migrations missing, or newer than this version | `schema` fail | Missing: `docker compose run --rm db-setup`. Newer: run the version that migrated, or restore a backup |
| The system's collation library changed under the database | `collation` fail | [Collation](#collation) |
| core-api does not answer on its operator port | `api` fail | `docker compose logs core-api` |
| core-api is another version than `admin-cli` | `api` warn | `docker compose up -d` and run `doctor` from the same Compose files |
| Object storage does not answer | `storage` fail | `docker compose ps minio`, `PENFII_S3_*` |
| core-api was refused a write because the store is full (in the last 24 h, since it started) | `storage` warn | Free space or grow the object store volume. `doctor` writes nothing, so a full store no upload has met yet is not seen |
| core-api was refused a write because the database is full (in the last 24 h, since it started) | `database` warn | Free space or grow the PostgreSQL volume. As for the object store, `doctor` writes nothing to find out |
| OpenSearch down or red | `search` fail | `docker compose logs opensearch` |
| An index is missing or holds another number of documents; deliveries given up | `search` warn | `search-status`, then `search-reindex` or `events-retry --consumer search` |
| Little room on the OpenSearch data disk | `disk` warn under 15% free, fail under 5% or when an index is read only | Free space or grow the volume. PostgreSQL or MinIO volumes on another disk are **not** seen here |
| Event deliveries given up, or waiting more than 5 minutes | `deliveries` warn | [Event deliveries that were given up on](#event-deliveries-that-were-given-up-on) |
| The mail server refuses the connection, TLS or sign-in | `mail` fail (warn when an invitation failed in the last 24 h) | [When mail cannot be sent](#when-mail-cannot-be-sent). Nothing is sent by the check |
| Web Push to some devices fails | `push` warn | `docker compose logs core-api` |
| Reminders, scheduled Sprint archives, automation runs or the outbox more than 10 minutes late | `background` warn | `docker compose logs core-api`; restart it if a worker is stuck |
| `PENFII_PUBLIC_URL` is not an origin | `config` warn | Fix `.env` |
| No backup recorded, the last successful one older than `PENFII_BACKUP_MAX_AGE_HOURS` (48), or its off-site step failed | `backup` warn | [Schedule backups](self-hosting.md#schedule-backups). A new installation warns until its first backup |
| The last successful backup another tool reported was not verified | `backup` warn | Check the backup, then [report it again](self-hosting.md#backups-made-by-another-tool) with `--verified` |
| The last backup run failed | `backup` fail | Read the output of the backup (`scripts/backup-run.sh`, or the other tool), then run it again |
| The last `files-verify` found missing or wrong-sized files | `files` fail (warn for orphans only) | [Object storage and PostgreSQL](#object-storage-and-postgresql) |

`backup` reads what `scripts/backup-run.sh` or [`backup-record`](self-hosting.md#backups-made-by-another-tool) recorded (a `backup.sh` run by hand records nothing by itself), with the time of the last rehearsal; `files` says `SKIP` until `files-verify` has run once.

### Operator port

core-api listens on `PENFII_OPS_BIND` (`0.0.0.0:9090` in the Compose files, off when unset) with `GET /status` (version, open live sockets, database pool, failed mail and push sends, seconds since a write was refused as full by the object store or the database) and `GET /metrics` ([Metrics](#metrics)). It has **no authentication**: do not publish the port (`ports:`) and do not proxy it. The web container does not forward it, and `/readyz` shows nothing of it.

### Metrics

`GET /metrics` on the operator port is Prometheus text (version 0.0.4). Penfii brings no monitoring system; read the page by hand with `docker compose exec web wget -qO- http://core-api:9090/metrics`, or let your own Prometheus, attached to the `frontend` network, collect it every 10 seconds or less often. Reading it asks the database nothing. Counters begin at 0 when core-api starts. A label is always one of the words below: no id, name, address or search text is on the page. It stays below 400 series and 32 KB.

All names begin with `penfii_`:

| Metric | Labels | Meaning |
|---|---|---|
| `build_info`, `start_time_seconds` | `version` on the first | What runs, and since when |
| `http_requests_total` | `group`, `class` (`2xx`, `3xx`, `4xx`, `429`, `5xx`) | Answered requests. `group` is the area of the API: `work` (Projects, Tickets, Sprints, automation), `docs`, `chat`, `files`, `search`, `account` (signing in, the Inbox and what a person keeps for themselves), `admin` (the Workspace, its people and settings), `mcp`, `oauth`, `ws`, `other` |
| `http_request_duration_seconds` | `group` | Histogram, 0.01 to 10 s, to the head of the answer. Live sockets and streams of events are not in it |
| `db_pool_size`, `db_pool_idle`, `db_pool_max` | | The connection pool |
| `db_pool_probe_seconds` | | Histogram: every 10 s, how long it took to get a connection |
| `db_lock_waiting` | | At the same moment, how many connections of core-api's role wait for a lock. Absent when it could not be read |
| `db_errors_total` | `kind` (`pool_timeout`, `lock_not_available`, `deadlock`, `statement_timeout`, `connection`, `storage_full`) | Errors of PostgreSQL and of the pool |
| `deliveries_due`, `delivery_oldest_waiting_seconds` | `consumer` (`watch`, `inbox`, `team_live`, `automation`, `doc_live`, `work_live`, `storage`, `search`) | Deliveries that are due and not done, and how long the oldest has waited |
| `deliveries_done_total`, `delivery_failures_total` | `consumer` | Deliveries done, and attempts that failed. One given back because the search service cannot be reached is no failure: it stays due |
| `dead_deliveries`, `oldest_waiting_delivery_seconds` | | Deliveries given up, and the longest wait of all consumers |
| `outbox_undispatched`, `outbox_oldest_seconds` | | Events that are due and not yet handed to the consumers |
| `search_index_difference` | `kind` | Entries PostgreSQL has and the index lacks (below 0: too many in the index), compared every 10 minutes. Absent while changes are on their way to the index |
| `open_sockets` | | Live sockets open now |
| `ws_opened_total`, `ws_lagged_total` | `kind` (`conversation`, `project`, `user`, `doc`) | Sockets opened, and how often one fell behind and had to be told to read again |
| `mcp_calls_total` | `outcome` (`ok`, `denied`, `rate_limited`, `conflict`, `error`) | Tool calls and resource reads. Each call with its tool is in the call record |
| `request_turns_waited_total`, `request_turns_refused_total` | `surface` (`web`, `mcp`) | Requests that did not get one of their person's turns (`PENFII_HTTP_USER_CONCURRENCY`) at once, and those of them that got none and were answered 429. A script that uses a web session counts as `web` |
| `request_turns_wait_seconds` | `surface` | Histogram of those waits |
| `request_turns_web_waited_behind_mcp_total` | | Web requests that began to wait while an AI app held a turn of the same person |
| `mail_send_failures_total`, `push_send_failures_total` | | Mail and Push that could not be sent |
| `storage_full_seconds_ago`, `database_full_seconds_ago` | | Since a write was last refused as full. Absent when none was |
| `backup_age_seconds` | | Since the last recorded backup that succeeded. Absent when none is recorded |

What is read from the database (deliveries, outbox, backup) is as of the last pass, once a minute.

| What you see | Look at |
|---|---|
| Everything is slow | `db_pool_probe_seconds`, `db_lock_waiting`, `db_errors_total` |
| One area is slow | `http_request_duration_seconds` of its `group`; the request log has the single routes |
| Notifications or automation rules are late | `deliveries_due`, `delivery_oldest_waiting_seconds` and `deliveries_done_total` of `inbox` or `automation`, `outbox_oldest_seconds` |
| Search is out of date | `delivery_oldest_waiting_seconds{consumer="search"}`, `search_index_difference` |
| Screens do not update | `ws_lagged_total`, `ws_opened_total` (rising fast: connections break and are made again) |
| 429 | `request_turns_refused_total`, `request_turns_web_waited_behind_mcp_total`, `mcp_calls_total{outcome="rate_limited"}` |
| 503 or 507 | `db_errors_total`, `storage_full_seconds_ago`, `database_full_seconds_ago`, `admin-cli doctor` |
| Backups stopped | `backup_age_seconds` |

Examples of alerts, to be fitted to your installation:

```promql
sum(rate(penfii_http_requests_total{class="5xx"}[5m])) > 0.1
histogram_quantile(0.95, sum by (le) (rate(penfii_http_request_duration_seconds_bucket{group="work"}[5m]))) > 1
increase(penfii_db_errors_total{kind="pool_timeout"}[5m]) > 0
max(penfii_delivery_oldest_waiting_seconds) > 300 or penfii_dead_deliveries > 0
increase(penfii_request_turns_refused_total[10m]) > 0
penfii_backup_age_seconds > 129600 or absent(penfii_backup_age_seconds)
```

To see which statement waits, turn on `log_lock_waits` or `pg_stat_statements` in PostgreSQL with a Compose override for as long as you look.

### Collation

PostgreSQL records the version of the collation library (the C library's sorting rules) each database was built with. After the image's C library changes, as with the move from Debian 12 to Debian 13 in v0.8.0, text indexes built by the old rules can be wrong: a unique value can be stored twice.

**With the bundled Compose files nothing is done by hand.** `db-setup` (`admin-cli db-provision`) compares the versions of the `penfii`, `postgres` and `template1` databases, rebuilds every index of one that differs (`REINDEX DATABASE`) and only then records the new version, before `migrate` and before core-api starts. It prints `collation: <database> <old> -> <new>, reindexed in <s>s`. It refuses while another client is connected (stop everything with `docker compose down`, without `-v`), stops with the name of a unique index that holds duplicates without changing data, and, when it is interrupted, does the work again on the next start. core-api refuses to start with `database collation version <old> differs from <new>: run db-setup`, and `doctor` shows it as `collation` fail. So give `docker compose up -d --wait` a `--wait-timeout` that leaves room for the rebuild.

**Your own PostgreSQL server** (not the bundled one) is outside what Penfii supports here; `db-provision` does the same when its provisioning role may reindex those databases. By hand, with every other client disconnected, as a superuser, in each of the three databases:

```sql
REINDEX DATABASE;                                     -- the database you are connected to
ALTER DATABASE penfii REFRESH COLLATION VERSION;      -- its name; only after the rebuild succeeded
```

`REFRESH COLLATION VERSION` does not check that anything was rebuilt.

## Object storage and PostgreSQL

`docker compose run --rm admin-cli files-verify` says whether the bytes PostgreSQL knows about are in the bucket, and what else is in the bucket. It runs while the service is in use, holds no lock and **never deletes or changes anything**. It lists the whole bucket (one request per 1000 objects, no content is read).

| Found | Meaning | What to do |
|---|---|---|
| `missing` | A file that is not deleted, or a profile photo, has no object. | Restore the object from a [backup](self-hosting.md#backup). People cannot download it. |
| `sizeMismatch` | The object is there with another size. | The same. |
| `orphan` | An object PostgreSQL does not know, older than the grace period (`upload`, `legacy`, `avatar`, `other` by the shape of its key). Left, for example, by a replaced profile photo whose removal failed, by a failed copy, by going back to v0.5.3 or earlier, or by restoring a backup made without `--pause`. | Nothing is urgent. Penfii does not delete them. |
| `retiredPresent` | The object of a deleted file is still there: its deletion is pending, was given up on (`events-dead`, then `events-retry`), or was done and the object came back (a restore). | `events-retry` for the dead ones. |
| `skippedYoung` | Not in PostgreSQL but younger than the grace period: it can be an upload in progress. | Nothing; not judged. |

- `--grace-hours` (default 24, at least 1) is how old an object without a row must be to count as an orphan. It must be longer than an upload can take.
- `--json` prints the counts. `--list FILE` writes one line per finding (class, key, bytes, last change; tab separated, readable by its owner only); `--list -` writes the lines to standard output and the summary to standard error. Keys hold ids only, never file names. In Compose a file written inside the container is lost with it: use `docker compose run --rm -T admin-cli files-verify --list - > findings.tsv`.
- Each finished run records its counts (nothing else is written) for `doctor`.
- Exit status: `0` they agree; `3` only orphans or objects of deleted files; `4` missing or wrong-sized; `1` it did not finish (nothing is reported from a partial listing).

## Storage and retention

Penfii has no quota for a Workspace or a person, and removes nothing to make room. What there is to look at:

- `docker compose run --rm admin-cli storage-report` (`--json` for a script): the size of the database and its 15 largest tables, the files of each Workspace by state, removed files whose object is not deleted yet, and the number of profile photos.
- Owners and admins see their own Workspace's files by use, and the limits, in Workspace settings (also `GET /v1/workspaces/{id}/storage` and the MCP tool `workspace_storage`).
- **Free disk space is measured by none of these.** Check the three volumes on the host:

  ```sh
  for v in penfii_penfii-pg penfii_penfii-os penfii_penfii-files; do
    sudo df -h "$(docker volume inspect --format '{{.Mountpoint}}' "$v")"
  done
  ```

  (`penfii` is the Compose project name; change it if yours differs.)

When the object store or PostgreSQL has no room, a save answers `507 storage_full`: nothing retries by itself, and the person is asked to tell an administrator. With the database's data files full (tried on a volume of limited size), sending a message and creating a Ticket answered `507` while reading, signing in, search and `/readyz` went on, `doctor` warned under `database` once a write had been refused, writes were accepted again as soon as there was room, with nothing restarted, and every message that had been accepted was still there. An object store that does not answer is `503 storage_unavailable`. A full disk under PostgreSQL's write-ahead log stops the database, which shows as `503 db_unavailable` rather than 507.

### Expected times and downtime

Measured values, to size a window with; they are no promise. A blank was not measured. Times grow with the data and with the disk.

| Installation | Writes paused by `backup.sh --pause` | Restore | `search-reindex` | Upgrade from v0.7.2 | Going back | Free disk needed |
|---|---|---|---|---|---|---|
| 67 MB database | 9 s | | | | | |
| 586 MB database, 181 MB of it indexes, 100,000 messages | | | | 42 s from `down` to healthy; the data directory did not grow measurably | | at least twice the indexes plus the database dump ([upgrade](self-hosting.md#going-back)) |
| 915 MB database, 1,514 files (360 MB) | 20 to 33 s | 10 to 14 s (database only) | 25 s | | | |
| 1,000 small files, hardly any database | under 25 s (the whole scheduled run) | | | | | |
| 10,000 small files, hardly any database | about 160 s (the whole scheduled run) | | | | | |
| 1.7 GB database volume (100,000 messages, 10,000 Tickets) | | | | 20 s from `up` to healthy; the database volume never grew beyond its size before the upgrade, the search volume went from 28 to 160 MB | | about 3.3 GB for the new images, besides the row above |
| 2.6 GB database (1.1 million messages) and 1,600 files (7.8 GB) | 219 s | 118 s, then 555 s to compare everything and build the search index | 679 s | | 758 s with `restore.sh`, the search index included | the backup took 8.7 GB |

- The pause reads every referenced file once through the object store, one after another, to record its hash: about 15 ms a file on top of the time its bytes take. Many files make a long pause even when they are small.
- `files-verify` reads no content: 2 s for 10,000 objects and 3 s for 100,000. It does not pause anything.
- The rows were measured on one 32-thread x86-64 machine with an NVMe disk, on different releases (v0.5.4 to v0.9.0 development), with other work running on it for the file counts and the last two rows. The messages of the last row are random characters, which makes the search index much larger and slower to build than ordinary text does.

### What is kept, and for how long

Everything below also stays in **backups** until you delete them. The Compose file does not pass the settings named here: to change one, add it under `core-api` → `environment` ([Configuration](configuration.md)).

| Data | Kept (setting) | Who deletes or restores | Grows |
|---|---|---|---|
| Messages | For ever. Deleting empties the text; **earlier versions stay**. Attached files nothing else uses are removed | Author or admin; no restore. Gone only when the channel or Project is erased | Steadily |
| Docs and versions | For ever; versions are not thinned | An admin restores from the trash; erasing is in the web app only | Versions × size |
| Automatic Doc records | 90 days (`PENFII_DOC_RECORD_RETENTION_DAYS`; `0` for ever), [below](#automatic-doc-records) | A manager of the page deletes one | One whenever another writer saves over a text, up to six an hour while one writer keeps saving; a full copy each |
| Tickets, revisions, comments | For ever. Emptying the trash by age (`PENFII_TRASH_RETENTION_DAYS`) is **off by default** | Project admin | Steadily |
| Projects and channels in the trash | Until erased. Automatic clean-up per Workspace is **off by default** (30 days when on) | Their admin who is also a Workspace owner or admin | — |
| Attached files | While something refers to them. An upload nothing took: 24 hours (`PENFII_UNBOUND_UPLOAD_GRACE_SECONDS`); a failed attempt: 15 minutes | Follows what holds them | **The main use of the disk** |
| Audit log | For ever, append only | Nobody | Slowly |
| Activity, events, change feeds | For ever | Nobody | **Fast** |
| Delivery receipts, dispatched outbox | 30 days (`PENFII_EVENT_RECORD_RETENTION_DAYS`) | — | Bounded |
| Idempotency records | 7 days (`PENFII_IDEMPOTENCY_RETENTION_DAYS`); those of Automation as long as the run | — | Bounded |
| Automation runs | 365 days (`PENFII_AUTOMATION_RUN_RETENTION_DAYS`) | — | Bounded |
| AI app name in history (Doc Versions, Ticket revisions and Activity) | As long as the history itself | — | The person and the app's name only; no tool, request or address |
| MCP call log and approvals | Reads 30 days, changes 365, approvals 365 (`PENFII_MCP_*_RETENTION_DAYS`) | — | Bounded |
| Sessions | 30 days after they end (`PENFII_SESSION_RETENTION_DAYS`) | — | Bounded |
| Drafts, Inbox, notifications, Later | For ever (a draft is emptied when sent) | The person | Slowly |
| Search index | Follows the source; can be rebuilt. One index of each kind, no record of searches ([Search](#what-is-kept-in-opensearch)) | — | Size of the text; twice that during a rebuild |
| Container logs | 10 MB × 3 per service (`docker/compose.yaml`) | Operator | Bounded |
| Backups | Made and kept by the operator | Operator | A full copy each time |

## Automatic Doc records

When a save changes a Doc's title or text, Penfii first keeps what it replaces if another person or AI app had written it, or if the same writer has been saving for ten minutes. A record holds that title and text, who wrote it and who replaced it (with the AI app's name), and the files the text names. Editors of the page read and restore records; they are not Versions and are not searched.

`PENFII_DOC_RECORD_RETENTION_DAYS` sets how long after a record was made (when its state was replaced) it is kept: **90 days** when unset or empty, and `0` keeps records **for ever**. This differs from the other retention settings, where `0` means the default. A negative or non-numeric value stops the server from starting. A record past the period is invisible at once, everywhere; an hourly pass then removes it and the files only it held. A shorter period takes effect at the next start and removes what is older for good. Versions are never removed by it.

A manager of the page can delete one record, for example after a password was pasted and saved. Delete every record that holds the text, and check the Versions: deleting a record does not change them or the backups.

## Deleted and erased content

**Deleting is not always erasing.** A Ticket, Doc, Project or channel in the trash keeps everything until it is erased for good. A deleted chat message keeps its earlier versions for its author and the channel's content auditors; its attached files are removed unless something else uses them. A deleted Ticket comment, Doc comment or Doc template is emptied at once: nothing restores it. A removed attachment loses its name and its bytes. The stored answer of the command that sent the message (`Idempotency-Key`) still holds the text and the file names until it is removed after `PENFII_IDEMPOTENCY_RETENTION_DAYS` (7).

**Erasing for good** (a Ticket, Doc, Project or channel) removes, in one transaction, the rows and also the copies made from them: Inbox entries and the text in notification records, the recorded facts of events, what Automation runs read and resolved, unsent drafts about the thing, dependency waiver reasons, file names, and the stored answers of commands (a retry with the same `Idempotency-Key` answers `404 not_found` and does nothing). What stays identifies what was erased without its content: ids, a Ticket's key, the name of a Project or public channel in the audit log, and counts. Text that people copied elsewhere (another Ticket, a message, a copy of a Doc) is theirs and stays.

**Backups** made before an erasure still hold the content until they are deleted by your retention schedule.

### Keep the list of erasures

`admin-cli erasures export` prints one line per erased thing: `{"kind", "id", "workspaceId", "at"}`, where `kind` is `ticket`, `doc`, `project`, `channel`, `ticketComment`, `docComment`, `docTemplate` or `docRecord` (an automatic Doc record that was deleted). It holds no titles, names or people. Keep the newest list **apart from the backups** and refresh it regularly; lists can be concatenated.

```sh
docker compose run --rm -T admin-cli erasures export > erasures.jsonl
```

### After restoring an older backup

A restore brings back what was erased after the backup was made. The list holds permanent erasures only: a chat message, comment or attachment that was deleted (not erased) after the backup was made comes back with its files. Before the service is opened to people, apply the newest list to the restored database: first without `--apply` to see the counts, then with it. In both forms the command holds up automation and changes of access while it runs, so do not use it beside a running service. A restored backup also carries its own Compose file and `.env`: if you have shortened `PENFII_DOC_RECORD_RETENTION_DAYS` since, set the shorter period again, in the Compose file under `core-api` → `environment` (in `.env` alone it does nothing), **before** the service is opened, or records you had let expire are shown again.

```sh
docker compose run --rm -T admin-cli erasures apply /dev/stdin < erasures.jsonl
docker compose run --rm -T admin-cli erasures apply /dev/stdin --apply < erasures.jsonl
```

It erases only what the list names and the database still has, needs no prior trashing, keeps sub-tickets (a sub-ticket whose parent goes becomes a task), writes an audit entry without a person, and finds nothing left on a second run. `notFound` counts what the restored database does not have: things made after the backup, and channels or Projects that are already gone (one that went with its Project, or any on a second run). The list names every Ticket, Doc and channel that went with a Project, so one that had been moved into it after the backup is erased where it is now.

**Held items.** Two things are not erased; the command names them and exits with status 1:

- a private channel that still has Tickets bound to it (the Tickets would become readable by more people): move or delete those Tickets;
- a Project that still holds a Ticket, Doc or channel the list does not name, typically one moved out of it after the backup and before it was deleted: each is printed with its id (a Ticket with its key); move it to where it should be, or delete it if it should go.

Do that in the web app, run the command again, and keep the service closed to everyone else until no id is held. The stored bytes of erased files are removed once core-api runs. If the server and the newest list are lost together, erasures made after the last surviving list cannot be applied again.

### Numbers after a restore

A restore, by hand or by putting back an older disk, takes change numbers and revisions back to the moment of the backup, and the next changes would get numbers that were already used for something else. `admin-cli after-restore --apply` prevents that. It runs with core-api stopped, in one transaction: it does everything or nothing. It reads no clock; each run draws two random steps.

- **Change numbers** of every Project and conversation, the message numbers of every conversation that has a message, and the access version of every Workspace, move on by more than 2^40.
- **Revisions and versions of what several people edit** move on by 100,000 to 1,000,000: Tickets, Docs, Sprints and their archive schedules, Milestones, saved views, workflows and their drafts, Ticket and Doc templates, label groups, Mirrors, Project calendars, ticket field settings, the MCP policy, the trash settings, drafts of automation rules and profile photos; also in archived Projects and in the trash. Content, "last changed" times and the history stay as they are. Until its next edit a Ticket's current revision is therefore higher than the newest row of its History; that row is the current one. After that edit the number that was read in between has no row in the History: use the row's own number.

It may be run again. It refuses, and changes nothing, when a number would get too large (`counter_exhausted`). An automation rule's draft has the smallest range: enough for more than 2,000 restores.

| | After the command |
|---|---|
| Guaranteed | Whoever comes back with a change number from before the restore is told to read again. A save with a revision from before it gets `version_conflict`, for everything named above. This holds for up to 2^40 changes per Project or conversation and 100,000 edits of one thing since the backup |
| Very likely | When the same backup (or an older one) is restored again, numbers given between the two restores could by chance meet the new ones: for a revision about 0.02% with 100 edits of the same thing on both sides, far less for change numbers |
| Not covered | Writes that send no revision; what only its owner edits (messages, comments, drafts, the Inbox, personal settings); a calendar, field setting, MCP policy or trash setting saved for the first time after the backup; the message numbers of a conversation that had no message in the backup; an AI app that gets the conflict, reads again and still writes its old text; keys of Tickets made after the backup, which can be given to other Tickets |

If the command is not run, nothing of this holds, and Penfii cannot notice it by itself.

### Copies left by earlier releases

Releases before 0.8.0 left some copies behind. To remove them: take a backup, run the command without `--apply`, review the counts, get approval, run it with `--apply`, and run it once more without (all counts 0). Backups made before still hold the copies until you delete the backups. The command changes only rows of things already erased or deleted, never anything live, in the trash, or a normally deleted message; it can run while core-api is up, and records `records.scrubbed` with counts in each workspace's audit log.

```sh
docker compose run --rm admin-cli scrub-erased
docker compose run --rm admin-cli scrub-erased --apply
```

## Health checks

Both are served by core-api and are reachable through the web container.

- `GET /healthz`: liveness. The process answers; nothing else is checked.
- `GET /readyz`: readiness. `200` while PostgreSQL answers. With search configured, an unreachable or red OpenSearch is reported as `"status": "degraded"` (still `200`; chat, projects and docs keep working). With object storage configured, `checks.storage` is `unavailable` when it does not answer a metadata request for a key that is never written (nothing is read or written), which also marks the instance `degraded`. `503` when PostgreSQL does not answer. The checks run at the same time and each gives up after 2 seconds, so the answer comes well inside the 5-second timeout of the Compose health checks even when every service hangs.
- **When the object storage is down**, everything but files keeps working. Opening or downloading a file the person may read answers `503 storage_unavailable` (the web app and MCP say the storage is temporarily unavailable, try again), not "not found"; a readable file whose object is missing is logged and answered `500`. Unknown or unreadable files return `404`. The server log names the cause (`object storage unavailable for this request`) with the endpoint, which the client never sees. When the storage is back, the same request works again without a restart.

`/readyz` also says how far the event consumers are behind: `checks.workers` is `ok`, `degraded`, or `unknown` (no reading yet, in the first minute after the start), and `receipts` carries `oldestWaitingSeconds` (the oldest delivery that is due and not done, per consumer), `dead` (deliveries given up on) and `takenAt`. The instance is `degraded` when a due delivery has waited more than 5 minutes or a delivery is `DEAD`; the status code stays `200`, so a health check never restarts the container for it. The numbers are read once a minute by a background task and kept; a request does not read the receipts table (it can be large). Use `/readyz` as a readiness probe only, never as a liveness probe (Kubernetes: `/healthz` for liveness).

**Monitoring.** Point an external monitor at `GET /readyz` through the web container (or your reverse proxy) and alert on a non-`200` answer **and** on `"status": "degraded"`: a lost search or object storage and stuck deliveries keep the status code `200`, so a monitor that only reads the code, and Docker's health state, do not see them. The Compose health checks are a slow, coarse signal for start order and `docker compose ps`: core-api is marked `unhealthy` only after 12 failed probes 10 seconds apart (about 2 minutes), and Docker does not restart an unhealthy container. `/readyz` does not check the mail server (see [When mail cannot be sent](#when-mail-cannot-be-sent)).

## Logs

core-api writes one `info` line per request (method, route template, status, latency; `error` for a 5xx) to standard output, without colour codes unless it is a terminal. The lines of `/healthz` and `/readyz` are `debug`, so they are not there at the default level (to see them, set `RUST_LOG=info,tower_http=debug` on the core-api container, for example in a Compose override file).

The Compose files keep at most three log files of 10 MB for every service (`json-file` with `max-size` and `max-file`); older lines are removed. A change of these limits, also the one that comes with an upgrade, applies only when a container is re-created (`docker compose up -d`; `docker inspect --format '{{.HostConfig.LogConfig}}' <container>` shows what a container has). Ship the lines to your own log store if you need them for longer.

### Core dumps

core-api has passwords, tokens and keys in its memory, so it asks the kernel at its start never to write that memory to a core dump; after a crash there is the log and no dump. A limit on the size of core files (`ulimits: core: 0`) would not be enough: the kernel ignores it where a program takes the dumps (`apport` on Ubuntu, `systemd-coredump`). If the kernel refuses, core-api starts all the same and logs `a core dump of this process could not be ruled out`. The kernel also gives the process's files in `/proc` to root, so looking into it (`ls /proc/1/fd`) needs `docker compose exec --user 0`. This is about core-api only, not about `admin-cli`, PostgreSQL or the other services.

## When mail cannot be sent

A message is sent **once**: there is no queue and no automatic retry, also not after a restart. A failure writes one `WARN` line, `SMTP send failed` with a fixed `reason` and the reply code (`docker compose logs core-api | grep 'SMTP send failed'`); the address and the server's reply are not logged. What else you see depends on the mail:

| Mail | What happens when it fails |
|---|---|
| Invitation | Sent in the background after the invitation is saved; the request waits at most 2 seconds for it and otherwise answers `PENDING`, and the invitation list shows the result. The invitation and its link are kept; the list shows the delivery as failed (also after core-api stopped while sending: 150 seconds after the invitation was saved). Copy the link, or choose "New link" to send a new one |
| E-mail address change | The person is told that the mail was not sent (`email_not_sent`) and nothing is left pending: ask again. The notice to the old address after a confirmed change is only logged |
| Password reset | The person is answered before the mail is sent and sees no error. Only the log line shows it: after the mail server works again the person asks again, or an operator uses `admin-cli user-set-password` |

A start-up line `e-mail is off: <reason>` means a setting is missing and nothing is being sent.

## Diagnosing a failed MCP request

Every answer of core-api carries `X-Request-Id`, an id the server makes for that request (an id the client sends is not read). The same id is a field of every log line of the request, the `requestId` in the `_meta` of an MCP tool result and in the `data` of an MCP protocol error, and the `request_id` of the call's row in the MCP call history. A person who sees an error gives the operator that id.

A failed request of the MCP and OAuth routes (`/mcp`, `/oauth/*`, `/.well-known/*`, the consent and grant routes, the Workspace MCP policy) also gets one line from the `penfii::diag` target (`INFO`), with fixed words only: `request_id`, `method`, `route` (the route template, never the address with its query), `status`, `stage`, `tool` (a tool of the catalog, when the call reached one), `code` and `elapsed_ms`. `stage` says where the request stopped:

| `stage` | Where | Typical `code` |
|---|---|---|
| `transport` | The connection: the Origin or Host is not allowed | `origin_or_host` |
| `auth` | Who is asking: no token, an unknown or expired token, a refused OAuth step | `missing_token`, `invalid_token`, `invalid_grant`, `authorize_error` |
| `protocol` | The message: not JSON, too large, not JSON-RPC, a version or method that is not served | `parse_error`, `body_too_large`, `rpc-32600`, `rpc-32601`, `rpc-32022` |
| `input` | The call: no or unknown tool, arguments that are not valid | `unknown_tool`, `name_required`, `invalid_arguments` |
| `policy` | Whether this person may: scope, Workspace policy, access, rate limit | `insufficient_scope`, `policy_denied`, `forbidden`, `not_found`, `rate_limited` |
| `core` | The work itself or what it needs | `internal_error`, `db_unavailable`, `storage_unavailable`, `bearer_check_failed` |

A request that never reached core-api (a connection that failed, a proxy that refused it) has no id and no line: look in the reverse proxy's log and in the client's. A failure before anybody has signed in (`transport`, `auth`) is logged up to 60 lines a minute; the rest are counted and the count is written when the minute ends. The failure of a signed-in person's call is always logged.

An MCP subscription stream (`subscriptions/listen`) is a long request, so it gets two `penfii::diag` lines at `INFO` instead of one on failure: `event="stream opened"` (`request_id`, `grant_id`, `requested`, `honoured`: counts, never the URIs) and `event="stream closed"` (`request_id`, `grant_id`, `reason`, `notices`, `elapsed_ms`). `reason` is `client` (the client closed the connection), `expired` (the access token ended; the stream ended with its result), `ended` (the token no longer stands: the grant was revoked or the account disabled), `shutdown` (the server is stopping; the stream ended with its result), `slow` (the client did not read for 30 seconds) or `error` (a check could not be made, the stream was closed rather than guess). The call history has one row per stream (`subscriptions_listen`, written when it closes). A server restart ends every stream within the drain time, before in-flight requests are cut.

What is never written to the log: tokens, the `Authorization` header and OAuth codes, invitation secrets and links, short-lived transfer credentials, the body of a request, the address with its query string, and the text of messages and documents. The client address and the User-Agent are not written either, unless you set `PENFII_DIAG_CLIENT_INFO=1`; they are personal data, so turn that on only to follow a problem, and note that the log's own retention then applies to them. The line is for operations; the audit log and the MCP call history keep their own contracts, and a log that cannot be written never fails a request. Logs of a reverse proxy or of the client are outside what Penfii controls.

## Background workers

The workers (event consumers, reminders, Sprint archive, retention, sweepers, search upkeep) run inside core-api; `PENFII_WORKER=0` stops them in one process.

| Work | Runs | Retry and limit | Final state | No double effect by | After a restart | Seen in |
|---|---|---|---|---|---|---|
| Outbox fan-out | every 500 ms | next round | none | `ON CONFLICT DO NOTHING` | continues | `doctor` `background` |
| PostgreSQL consumers (watch, automation, inbox) | every 500 ms | 5 s, doubling to at most 900 s, 12 attempts | `DEAD` | effect and receipt in one transaction | continues | `/readyz`, `events-dead`, `events-retry` |
| External consumers (search, storage, live Docs and teams) | every 500 ms | the same; 60 s lease, renewed; an outage of the other service is not an attempt | `DEAD` | idempotent | after the lease ends | the same |
| Web Push | after the Inbox item is stored | 2 s, 10 s | dropped; 404 or 410 removes the subscription; a batch beyond 64 at once is dropped | best effort | **lost** (the Inbox item stays) | log, `doctor` `push` |
| Invitation mail | in the background; the request waits at most 2 s for it | none | `FAILED` | token hash | **lost**; reads `FAILED` after 150 s | invitation list, `doctor` `mail` |
| Password-reset and e-mail-change mail | in the background | none | dropped | the newest token wins | lost | log |
| Reminders | every 15 s | one transaction each; a failed one is tried again in the next pass | `FIRED` or `CANCELED` | row lock | continues | log, `doctor` `background` |
| Scheduled Sprint archive | every 15 s | every pass, no limit | stays `SCHEDULED` | row lock | continues | log, `doctor` `background` |
| Automation schedules and runs | every 10 s, and at once for a manual run or a retry (approval check every 60 s) | 30 s times the attempt, 5 attempts, 120 s lease | `FAILED`, `PARTIAL` or `BLOCKED` | occurrence key, idempotency key per step | from the first unfinished step | run history, `doctor` `background` |
| Clean-up (unattached files every 10 min; records, trash, recent items, automation history, MCP records every hour) | timers | next round | none | safe to repeat | continues | log |
| Search upkeep (1 to 30 s), index count check (600 s), delivery reading (60 s) | timers | next round | none | idempotent | continues | `/readyz`, `search-status` |

Rules for background work (new workers follow them):

- The intent is stored in PostgreSQL before the effect. Work that is not stored is best effort, and the documentation says so.
- The failure of one item does not stop the others.
- An effect outside the database is idempotent, or is tried once and its result kept as a state.
- A retry has a limited number of attempts and delays and ends in a state that can be listed, or it is a clean-up that is safe to repeat.
- An outage of a service the work depends on is not counted as an attempt of the item.
- No secret (such as a token) is stored for the sake of a retry.

- **A panic inside one unit of work is that unit's failure.** One event that panics in a consumer is recorded like an error (`last_error_code` is `panic`), is retried with the usual delays, and becomes `DEAD` after 12 attempts (`admin-cli events-dead`); the other events and consumers go on. A panic in one pass of a reminder, Sprint-archive, retention, sweeper or search pass is logged as an error and the pass is retried at the next tick; a Sprint whose archive panics stays scheduled and does not stop the other Sprints.
- **A panic that gets out of a worker's loop ends the process.** core-api logs it as an error with the worker's name, shuts down in the usual order (HTTP, workers, database pool, within the 10 seconds of a stop) and exits with a non-zero status. Nothing restarts a worker inside the process: the container runtime does (`restart: unless-stopped` in the Compose stack). Every panic of the process is also logged through the log with its place (`panic` at `error`).
- **What to watch.** A restarting core-api shows as a rising restart count (`docker ps`, `docker inspect`) and an error line naming the worker. If it restarts again and again, the cause is data that makes a worker's loop panic every time: read the panic line, fix or remove the data. A process started without a restart policy (a bare binary) simply stays down. Requests in flight are cut when the process ends; delivery and leases recover on the next start by design.
- A panic in a request handler is not a worker failure: that request is answered `500 internal` and logged (the process keeps running); a panic while sending a Web Push or a password-reset mail is logged and nothing else.
- **Stopping.** The order is: HTTP stops taking connections and finishes its requests (4 s), the workers stop (3 s), the Web Pushes and invitation mails already on their way get 1 s and the rest are cancelled (a push is best effort and the Inbox item is there either way; a cancelled invitation mail reads as failed later), and the database pool closes, all inside the 10 seconds Docker gives a stop. At most 64 batches of pushes are on their way at once; a batch that comes while 64 are still being sent is dropped with a warning.

## Search

PostgreSQL is the source of truth; the OpenSearch index is derived data and can always be rebuilt (`admin-cli search-reindex`).

- **Without OpenSearch**, core-api starts, logs a warning, and content search answers `503 search_unavailable`. Finding people, teams, projects and channels comes from PostgreSQL and keeps working.
- **Keeping the index right.** Index updates are an event consumer. A delivery is charged an attempt only when the failure is shown to be its document's own, so a long outage never gives a healthy delivery up, and one bad document never holds up the rest.
  - **OpenSearch does not answer** (or refuses the credentials): nothing is charged, indexing pauses and asks every 5 seconds whether it answers, and goes on by itself. No command is needed. The log says `search indexing is paused` and later `search indexing goes on`.
  - **It answers, but a write fails** (5xx, 429, a time-out, a disk watermark's `cluster_block_exception`, an index that is blocked or missing): a request that failed as a whole is sent again in halves. A document that fails while a write to the same index succeeds after it is charged an attempt, retried with growing delays and marked `DEAD` after 12. When no write to that index succeeds, nothing is charged: its deliveries are left alone for 30 seconds while the others go on, and the log says `held back`. Answering is not taken as proof that writes work.
  - **A document is refused for its content** (a mapping error, or a request too large or malformed): it is charged, as above; see [Event deliveries that were given up on](#event-deliveries-that-were-given-up-on).

  In every case `search-status` shows how long the oldest delivery has waited and `/readyz` is `degraded` after 5 minutes, or once a delivery is `DEAD`. If a kind holds no other document to compare with, a document that always fails is never given up; it shows as that age. A background task rebuilds any index that is missing or has an old mapping (an upgrade that changes how text is analyzed does this once on start-up: the old index keeps answering until the new one is promoted, and is then deleted). After changing the analyzer, run `admin-cli search-reindex`. Deliveries that an earlier release marked `DEAD` during an outage stay so: run `admin-cli events-retry --consumer search` once.
- **Missing or left-over documents.** Every 10 minutes core-api compares, for each kind, how many documents PostgreSQL has with how many the index holds; `admin-cli search-status` does the same at once and prints both numbers. A difference is reported (`search-status` marks it `DIFFERS`, `/readyz` lists it under `searchIndex.drift` without changing `status`, and the log warns) only when no change is waiting for the index and nothing changed while counting; a busy server is often not comparable. It finds missing or left-over documents when they change a count, and no old content. Nothing is repaired by itself: run `admin-cli search-verify --kind <kind> --repair` or `admin-cli search-reindex --kind <kind>`.
- **One kind rebuilt on upgrade.** When a release changes which objects one kind holds, only that kind is rebuilt once on start-up, the same way (its index name carries the new version). The file index is rebuilt this way after the upgrade that adds files in Doc pages and on Doc comments; until the new index is promoted those files are not found, and nothing else changes. `admin-cli search-status` shows the progress; `admin-cli search-reindex --kind file` starts the same rebuild by hand.

### Comparing the index document by document

```sh
docker compose run --rm admin-cli search-verify                       # report only
docker compose run --rm admin-cli search-verify --kind ticket --repair
```

Run it after a restore that kept the OpenSearch volume, after a drift warning, or when search shows something that is not so. It is not run by itself. For each kind it reads every id on both sides, 1,000 at a time, builds each document from PostgreSQL the way indexing does, and prints how many are `missing`, `left-over` (the index holds what it must not) and `old`, with their ids. No content is printed. A difference is looked at a second time before it is reported; while changes are still waiting for the index it says so, and a difference may then only be a delay.

`--repair` indexes or removes only the differing documents, with the same versioned write as ordinary indexing, so a change made while it runs is not overwritten. It exits with 0 when index and database agree (with `--repair`: after it), 3 when they differ, and 1 when a kind could not be compared, for example while it is being rebuilt. It refuses a prefix that holds another database's indices. It reads about as much as `search-reindex` and writes far less: on one 32-core machine with PostgreSQL and OpenSearch beside it, comparing 12,000 short Doc pages took under 1 second (a reindex of them 10 seconds), and repairing 500 of them about 1 second; long bodies, a remote database or a small server take longer. `search-reindex` remains the way to replace an index after an analyzer or mapping change. Give it the same `PENFII_SEARCH_*` limits as core-api, or long documents are reported as old.

### Search index prefix

Index names are `<prefix>-v<mapping>-<kind>-<time>` with an alias `<prefix>-<kind>`. The prefix is the only thing that keeps two environments apart on one OpenSearch, so give each environment its own `PENFII_OPENSEARCH_INDEX_PREFIX`.

- Each index records which database made it. If another database's indices already use the prefix, core-api refuses to start (`search_prefix_in_use`) rather than write into them. The same happens after you drop and recreate a database: delete the old indices (`curl -X DELETE '<opensearch-url>/<prefix>-*'`) and let the index build again.
- Changing the prefix leaves the old indices alone; delete them yourself when they are no longer needed. The new prefix is built from PostgreSQL on start-up.
- `admin-cli search-status` prints the prefix in use, this database's owner id and the state of each index. core-api logs the prefix at start-up.

### What is kept in OpenSearch

What is deleted in Penfii leaves the index with the next delivery, normally within a second or two, and no copy of it stays behind in OpenSearch:

- **One index of each kind.** After a rebuild the new index is checked against the number of documents in PostgreSQL and takes over; the one before it is deleted. During the rebuild both take room. core-api also looks when it starts, after `admin-cli search-reindex` and once an hour, and deletes older indices with this installation's prefix that a stopped rebuild or a release up to v0.8.0 left. It never deletes the index that answers searches (the one the alias `<prefix>-<kind>` is on), an index of another prefix or database, or anything of a kind that is being rebuilt. The log says `removed an earlier search index`.
- **Going back to an earlier index** is not possible: rebuild with `admin-cli search-reindex`.
- **No record of searches.** Up to v0.8.0 the bundled OpenSearch kept its slowest searches, with the words people looked for, for seven days (`top_queries-*`, the `query-insights` plugin). The image no longer has the plugin, and core-api deletes what it left. **On an OpenSearch of your own that has the plugin** core-api leaves those indices alone; turn the recording off there if you do not want it (`search.insights.top_queries.latency.enabled`, `.cpu.enabled` and `.memory.enabled` set to `false`).

Each index is refreshed every second (`refresh_interval: 1s`), also when nobody searches, so the first search after a pause does not wait. core-api sets this on indices that have no value of their own; one you set yourself stays until the index is rebuilt.

## Database timeouts

The runtime role's sessions use `lock_timeout` 5s, `statement_timeout` 30s and `idle_in_transaction_session_timeout` 60s (`admin-cli db-provision` sets them with `ALTER ROLE`). They are an operating baseline for a pool of about ten connections, not PostgreSQL defaults: a lock wait or a runaway statement should free the connection instead of stalling every request. There is no global `transaction_timeout`. The owner role that runs migrations is not given these limits. `jit` is `off` for the runtime role as well: its statements are short, and PostgreSQL spent more time compiling one than running it.

The runtime role can append to and read the audit log (`penfii.audit_entries`) but cannot update, delete or truncate it, and it can read the migration history but not write it. `admin-cli migrate` and `admin-cli db-provision` both apply these limits and are safe to repeat, so an installation that upgrades or is restored gets them on its next run. An installation whose only role owns the tables (from before the owner/runtime split) is not limited this way until it runs `db-provision` with a separate runtime role.

A statement that is supposed to run longer sets a higher limit inside its own transaction with `SET LOCAL`. The paths that hold a transaction across more than one statement today are bounded batches: event consumers take 50 receipts, the unbound-upload sweep takes 200 files, trash purge takes a limited number of tickets, and a search reindex reads one page of ids at a time. None of those is given a higher limit; a page that cannot finish in 30 seconds fails and is retried rather than holding a connection. A lock that is not granted in time (`55P03`), a deadlock (`40P01`) and a connection the pool could not get are answered to the client as HTTP 503 `db_unavailable` with `{code, message}` only: no `Retry-After`, no SQLSTATE, no table name. A statement cancelled by `statement_timeout` (`57014`) stays an internal error (HTTP 500). The server does not automatically retry requests. A command that records its own idempotency key could be retried on `40P01` or `40001` only; none is retried today, because those errors are not something the current transactions produce (writes are not `SERIALIZABLE`, and lock order is the application's).

## Event deliveries that were given up on

A consumer (Inbox, Watch, search, and `storage`, which deletes a retired file's object) tries an event up to 12 times (search charges an attempt only for a failure that is shown to be the document's own, see [Search](#search)). For a consumer that works outside the database, each claim counts, including a claim that happens because the previous worker's lease ran out without a report; a worker that keeps dying reaches `DEAD` instead of being claimed forever. A failure of the handler does not add another count on top of the claim. For a consumer whose work is only rows, the count goes up when the handler fails, inside the same transaction. After 12 the delivery is `DEAD` and the others carry on. Nothing is removed. `events-dead` prints that count.

```sh
admin-cli events-dead                         # list them
admin-cli events-retry --consumer inbox       # or --event <id>, or --all
```

`events-retry` only changes `DEAD` deliveries back to pending with new attempts, and a running core-api picks them up. Consumers are safe to run twice for the same event.

### How fast the database grows

**Measured** with v0.7.2 under a mixed load: each 1,000 writes added about 2,270 KiB to the database, indexes included. The largest parts were idempotency records (463 KiB), Inbox items (367), events (339), the people each event goes to (330) and Ticket revisions (157).

**Estimated** from that, for 50 people who each make 100 writes a day on 250 days a year, which is 1.25 million writes a year: the rows that never expire take about 1.3 KiB per write, so about **1.7 GB after one year and 5 GB after three**. The records that are removed by themselves (below) stay at the size of their retention period and do not add up over the years.

Not in these numbers: attached files, which are usually the main use of the disk, and the text of Docs and their versions, which depends on how long the pages are and how often they are saved. A different number of people or writes scales the estimate in proportion. Compare it with what `storage-report` shows on your own installation over a few months.

## Records that are removed by themselves

core-api removes records that only serve processing, about a minute after it starts and then every hour. None of them is history:

| Records | Removed |
|---|---|
| Delivery receipts of an event that every consumer has finished | 30 days after the last delivery |
| Dispatched outbox rows | 30 days after the dispatch |
| Idempotency records (`commands`) | after 7 days. Those of an Automation step stay as long as the run does (365 days). Those of incoming webhook deliveries go after 7 days whatever the setting says |
| Sessions that ran out or were revoked, with their sign-in attempts | 30 days later |

A receipt that is pending, running or `DEAD` is never removed, nor any receipt of the same event. Events, change feeds, activity, revisions and the audit log are history and stay. The settings are in [Configuration](configuration.md). One pass removes at most 20 batches of 5,000 rows from each table, so the first clean-up of an old installation is spread over several hours. The first passes after a long stop of the clean-up also take longer: with 3 million delivery receipts all due, finding them took about 1.6 seconds in our measurement, against about 0.1 seconds in a normal hour. A delete frees space for PostgreSQL to use again (autovacuum) and does not make the database smaller on disk; if you need the disk back, run `VACUUM FULL` or `pg_repack` on those tables in a maintenance window.

## Running more than one core-api

The supported install runs **one** core-api. A second one starts and serves requests, but these things are per process, and a person connected to the other instance feels them:

- **Live notices.** When something changes (a message, a ticket, an Inbox item, a person's channels), the process that handled it sends a notice on a broadcast in its own memory, and only the sockets connected to that process get it. A person on another instance sees the change when their client next reads (a reload, a reconnect, the window regaining focus), not live. The conversation socket repairs a gap on the next notice it does receive; the Project board socket reads the Ticket changes it was not told of at its next heartbeat (15 seconds); the user socket has no replay. An Inbox item is announced by the instance that processed its delivery, which may not be the one the person is connected to. Sticky sessions do not help for that reason. What a person may read is the exception: a change to it also raises a counter in the database, and the person's `accessVersion` (at `GET /v1/me` and in `user.ready`) is computed from those counters, so a client that was connected to another instance, or to none, still learns on its next connection that its access-dependent lists are out of date (see [the access version](api.md#the-access-version)).
- **MCP streams** (`subscriptions/listen`) are open connections of one process and listen to that process's notices: a change made through another instance reaches a stream only by the 30-second look at the Project change feed (Ticket changes only). Their limits (4 open per grant, 256 per process) are counted per process too.
- **The `/mcp` rate limit** is counted per process: with N instances a grant can make N times the calls per minute. (The sign-in throttle is kept in PostgreSQL and is shared.)
- **An AI app's refresh sent twice** ([Refresh tokens](configuration.md#refresh-tokens)) is answered again only by the process that answered it first. Sent to another one, the second request ends the connection.
- **Workers** can run on several instances: event consumers claim deliveries with a lease, reminders, scheduled Sprint archives and the unattached-upload sweep take their rows with `SKIP LOCKED`, the trash sweep re-checks each ticket under its row lock, and the MCP retention purge only deletes what is old. Search upkeep has no lock: two instances may build the same index at once, which is harmless (writes carry versions) but does the work twice. `PENFII_WORKER=0` turns the workers off in an instance that should not run them. `/readyz` reports the receipts, which are in PostgreSQL, so every instance says the same.

Carrying the notices between processes (for example through PostgreSQL `LISTEN/NOTIFY`) is not done; it would change the sockets' receive path and the event workers' wake-up (they poll every half second today), and it is the step that would make more than one instance a supported install.

## Automation: schedule, restart and the permission gate

**One core-api runs the rules.** The automation worker (schedule pass, then the queue of runs) is one loop in the core-api process: it wakes every 10 seconds, and at once when somebody starts a rule by hand or retries a run, and runs the queued runs one after another. Several instances are not a supported way to run it (see above): the pieces that make it mostly safe are in PostgreSQL (a run is claimed with `FOR UPDATE SKIP LOCKED` and a 120-second lease; an occurrence is queued once, by its identity; each step has an idempotency key; the permission gate below is a database lock), but the live notices of a step's writes are per process, and a step longer than the lease could be taken again by another instance. Nothing here was run on more than one instance except as an experiment, and no support is claimed.

- **Restart.** Stopping core-api (SIGTERM) stops taking requests, stops the workers and closes the pool (each with a time limit); a run that is still unfinished is continued by the next core-api as after a crash. A crash (`kill -9`, power) leaves the run `RUNNING` with its lease. After the lease (120 seconds) the next core-api continues it: steps that succeeded are not run again, the step that was cut off is run again under its idempotency key. Occurrences that came due while core-api was down are looked at once it is up: the latest one runs when it is at most 24 hours old (`RUN_ONCE`), earlier ones and, with `SKIP`, all of them are recorded as skipped with the reason `missed`. Nothing is run twice.
- **A slow step holds the queue.** Runs execute one at a time and the schedule pass waits for the queue to empty, so a step that does not finish delays every other run and every schedule in that core-api. Every step is one database transaction bounded by the runtime role's `lock_timeout` (5 seconds) and `statement_timeout` (30 seconds); a core-api started with a role that lacks them (not the provisioned one) has no bound. A lateness caused by a long queue is judged as a missed occurrence by the 10-minute rule above, exactly like a restart.
- **The permission gate (migration 0008).** One PostgreSQL advisory lock per Workspace orders an automation step against a change of who may read or write: the step takes it exclusively, asking again every few milliseconds, as the first statement of its write transaction; every writer of a permission row takes it shared, through row triggers on `workspace_members`, `channel_members`, `dm_members`, `channels`, `project_user_grants`, `project_group_grants`, `project_teams`, `team_members`, `group_members`, `groups`, `teams` (archive), `projects` (archive and trash; migration 0009) and `tickets` (Project, channel, trash, purge). `penfii.in_share_scope` reads the same grants as `penfii.has_project_role` (written out in one query: a nested SQL function call is planned again on every row) and returns false for a Project in the trash, so moving a Project to the trash or back is a permission change: it takes the same shared lock, and a step that starts after it sees the new state. `admin-cli` and SQL are covered as well. A test fails when the permission queries start to read a table that is not covered.
- **What an operator sees.** A permission change waits at most for the step that is writing (milliseconds; measured 53 ms at most with 2,000 readers asked). The services that make the change take the gate before they lock any row, so the change does not meet a step in a deadlock. A step that meets an open permission change, for example a long administrative transaction, waits for it; after 5 seconds it ends the attempt as `db_unavailable` (run state `FAILED`, reason `db_unavailable`, retried after 30 seconds times the attempt, at most 5 attempts) and the log carries `automation run was interrupted` only when the whole run was. A person's transaction that wrote a permission row without the gate first (a writer outside the services, such as hand-made SQL) and then meets a step in a lock order that crosses is ended by PostgreSQL after `deadlock_timeout` (1 s): the step is retried or that request answers `503`. `pg_locks` shows the gate as an advisory lock of the database; nothing is held outside a transaction. Creating the triggers (migration 0008) takes a short `SHARE ROW EXCLUSIVE` lock on each of the tables above, one statement after another in the migration's transaction: it waits for transactions that are writing those tables and blocks new writers for the moment it needs; it does not read or rewrite rows, so it does not depend on the table's size, but run it as every migration is run, before core-api starts.

- **What a schedule and the history cost.** Measured on one PostgreSQL 17 (debug build of the server, so read them as an upper bound): a schedule with a `targetFilter` reads up to 500 candidate tickets of its Projects one by one, as its approver would read them, and keeps the first 50 that match: 36 to 52 ms when every ticket matches, **3.9 to 5.8 seconds per occurrence when the filter matches none** of 600 tickets. The worker does one rule after another, so many such rules in large Projects make later occurrences late (judged as above); keep a scheduled filter selective in the cheap fields (status, due date) or the Project small. Reading a rule's run history with 30,000 retained runs takes 10 ms and with 300,000 runs of one rule 50 to 120 ms (the newest 50, no filter), linear in what that one rule keeps; the default retention is 365 days (`PENFII_AUTOMATION_RUN_RETENTION_DAYS`). An index on the rule and the run's sequence was tried and the planner did not use it for these sizes, so none was added. Claiming the next run stays 0.04 ms with 300,000 finished runs in the table (a partial index holds only queued and running ones).

## Workspace administration

Workspace roles are `OWNER`, `ADMIN` and `MEMBER`. Owners and admins manage the workspace in the web app under *Workspace administration*: members and roles, removing members, invitations, team membership and the audit log. Ticket trash and purge are in a project's settings.

The server decides every request from the person's current membership in PostgreSQL, so a change takes effect on the next request; open sockets close when a person's access changes. Sensitive actions (removing a member, disabling an account, purging a ticket, changing MCP policy) need a recent proof of who the person is (`PENFII_REAUTH_WINDOW_SECONDS`): the password, or a new sign-in at a provider ([what a provider has to send](configuration.md#confirming-again-through-a-provider)). Disabling an account ends all its sessions and OAuth grants at once and blocks sign-in. Only an owner invites or grants `OWNER` or `ADMIN`.

### Projects and their admins

A project keeps an admin who can act. Whoever counts as an admin counts only while they are an active member of the workspace **and** their account is not disabled; the same meaning is used for the last owner of a workspace, the last manager of a team and the last manager of a private channel.

- The last such **direct** admin of a project cannot be demoted or have their grant taken away, by anyone, themself included (`409 last_project_admin`). Other changes to the project's grants are not held up by it.
- Removing a member or disabling an account is never refused for this. Before you do it, the confirmation lists the projects that would lose their last direct admin, saying whether an admin through a team or group stays (the project is still managed) or nobody would be left. `admin-cli user-disable` prints the same as warnings.
- A project can end up with no active admin by any source (directly, through a team that takes part with the admin role, or through a group). Nobody can manage it then, a workspace owner or admin included, because a workspace role gives no role in a project. Under *Workspace administration* a section **Projects without an admin** lists them, and an owner or admin can **name an admin** for one: the one named becomes its direct admin, nothing is promoted automatically, and only a project without an active admin can be recovered this way. Naming gives the owner or admin no power in the project; naming themself is allowed and is the one way they get any. The person named can read the project's content, which the confirmation says, and the audit log records it as `project.admin_recovered` with whether it opened the project to someone who could not read it.
- Enabling an account again brings its admin role back as it was, next to an admin named in the meantime. Nothing is tidied up on its own.

### Docs without a manager

A Doc page shared with a Project or with invited people is managed only by its manager participants, and a workspace owner or admin has no part in it. Removing a person from the workspace revokes every participant row they were given, a manager's too, so such a Doc can be left with no manager (a manager whose account is disabled does not count either). Its content and history are kept; the row on a Doc the person created stays. A Doc open to the whole workspace is not affected: its creator and the workspace owners and admins manage it.

Under *Workspace administration* > *Recovery*, **Docs without a manager** lists these Docs by title, creator and date, never content (`GET /v1/workspaces/{id}/docs-without-manager`). A workspace owner or admin can **name a manager** for one (`POST /v1/docs/{id}/manager-recovery`, needs a recent sign-in): the person named, an active member with an enabled account, becomes its manager and can read and edit it, which the confirmation says. Nothing is promoted automatically, and only a Doc without an active manager can be recovered this way (`409 doc_has_manager`). Naming gives the owner or admin no access; naming themself is allowed and is the one way they get any. The audit log records it as `doc.manager_recovered`, with whether it opened the Doc to someone who could not read it.

Migration `0003` applies the same revocation to people removed by earlier releases (Team, Group and direct Project rows, Doc participant rows including a last manager row, and auditor rows), only for members who are inactive when it runs, and records one `member.access_cleaned` entry per person and workspace with `via: migration 0003`.

### Private channels

A private channel is open only to the people in it. Its creator is its first manager. **Running** a channel and **reading** it are different things:

- The channel's **manager** reads it and runs it: adds people (a workspace member, and in a Project's channel only someone who takes part in the Project), takes people out, makes a member a manager or a plain member again, turns *Let members add other people* (`allowMemberInvites`, off by default) on or off, changes the description, and manages its webhooks. The channel's *Add people* dialog does the people part.
- The **admin of its Project** runs the people and the settings the same way **without being able to read the channel**: they see the channel under *Project settings* > **Private channels** (name, description, counts; never messages or files), can put other people in, take people out, make others managers, change the switch and the description, and see and revoke its webhooks. They cannot read or post in it, cannot put themself in or make themself a manager (`403`), cannot create or rotate a webhook (a webhook posts into the channel, so only someone who may post issues one: the manager, or an admin who is in the channel), and cannot make the channel public. Every such change is recorded in the audit log (`channel.member_added`, `channel.member_removed`, `channel.member_role_changed`, `channel.allow_member_invites_changed`, `webhook.revoked`) with `actorCanRead`, so an admin who did it without reading the channel shows.
- A workspace owner or admin is not an admin of someone's private channel: they have no part in it unless they are its manager or are named by the recovery below.
- A plain member reads and posts, adds people only while the channel allows member invitations, and can leave.

The API does not let a channel lose its last manager: making the last manager a member, taking them out, or the last manager leaving, is refused with `409 last_manager`, so hand the role to someone else first. A manager counts only while they are an active member of the workspace with an account that is not disabled **and** still take part in the Project of a Project's channel, so a manager who is disabled or who lost the Project does not keep the channel run. (Such a manager can leave the channel without one.) A person who is added, made a manager, taken out or leaves sees their channel list change without reloading. The changes are also recorded as domain events (`channel.member_added`, `channel.member_role_changed`, `channel.member_removed`). Removing a person from the workspace takes their channel memberships, so it can leave a private channel without a manager; that is never refused for it. Before you do it, and before disabling an account, the confirmation lists the private channels that would be left without a manager (`admin-cli user-disable` prints them as warnings), and the audit entry `member.removed` records how many channels were cleared and which were left without a manager.

**Names.** Whoever may change a channel's description may rename it (*Channel settings* > *Name*). A new channel, or a new name, may not be one another channel of the same Project already has (for Workspace-wide channels: another Workspace-wide one), compared without outer spaces, letter case, runs of spaces and Unicode form (`409 channel_name_taken`). Archived channels count, channels in the trash do not. Only channels the person may already know are compared (those they can read, and all of a Project they administer), so a refusal never tells of a private channel; two channels can therefore share a name, and names that already did stay as they are: their description can be edited and they can be unarchived or restored. Links, webhooks, subscriptions and notification settings follow the channel, `#oldname` typed into a message stays as written, and nothing is posted. The audit log records `channel.renamed`, with the old and new name for a public channel only.

**Visibility.** Making a private channel public is the manager's alone: it shows what was said before to people who could not read it. Making a channel private is for the people who run it (a Project's admin, the manager, and a workspace owner or admin for a public workspace-wide channel); whoever does it and is not in the channel loses it themself. A change of visibility neither makes nor removes a membership: people who are in the channel stay, a public channel's other readers (its Project's people, or the workspace) read it only by the public rule, so turning it private closes it to them and turning it public opens it to them. They see the change without reloading, and the audit log records it as `channel.visibility_changed` with who did it and whether they were in the channel. A channel's Project and Team are fixed when it is created.

**Projects and the channels in them.** The access to a Project's channels follows the person's part in the Project. When a person stops taking part (their direct role is removed, the Team that gave them the role is unlinked or loses its role, or they leave the Team), their memberships of the Project's channels, private and public, and with them any manager role, are taken away in the same change; if they still take part another way they keep them. Taking part again brings none of it back: a private channel has to be opened to them again, a public one is open by the Project. A channel membership left by an older version for a person who does not take part is not a way in either: it grants no reading, writing or role, and the upgrade removes it. This can leave a private channel without a manager; it is never refused for that and the channel is listed below. The audit entry of the change (`project.grant_removed`, `project.team_unlinked`, `project.team_participation_set`, `team.member_removed`) records how many channels were cleared and which were left without a manager.

A private channel with no active manager, whatever the cause (it never had one, its managers were removed or disabled, or a public channel without a manager was made private), is listed under *Workspace administration* in **Private channels without a manager**. A workspace owner or admin can **name a manager** for one: the one named becomes its manager and can read it, which the confirmation says, nothing is promoted automatically, and only a private channel without an active manager can be recovered this way (`409 channel_has_manager` otherwise). Naming gives the owner or admin no access; naming themself is allowed and is the one way they get any. The audit log records it as `channel.manager_recovered`, with whether it opened the channel to someone who could not read it. A manager whose account is enabled again is a manager next to the one named in the meantime; nothing is tidied up. A public channel can have no manager: it is not listed and there is nothing to recover, and in it only a manager can delete other people's messages, so with none nobody can; a workspace owner or admin and a Project's admin get no moderation power there. A separate policy for moderating public channels is not written yet.

The audit log covers membership and role changes, account disabling and enabling, invitations, team membership, ticket trash, restore and purge, and project designation and OAuth entries. Invitation tokens are never written to it. An entry made through an MCP client is the person's, and says which client: its data has `via: "mcp"` with the grant, client and call ids, and the web app shows the client's name next to the person.

A refresh of an AI app's tokens that was sent twice and answered with the same tokens again (see [Refresh tokens](configuration.md#refresh-tokens)) writes the log line `oauth refresh token sent twice` at `WARN` with `in_a_row`, and an entry `oauth.refresh_repeated` with the connection's id and the same number. The entry belongs to a person's connection and not to a Workspace, so it is read in the database only. One now and then is an app that refreshes twice at once; `in_a_row` of 2 or 3 is an app that always does, or a copy of its token in use. `oauth refresh token reuse; token family revoked` is the end of the connection, with one entry `oauth.refresh_reused`.

## Archived and trashed Projects and channels

- **The write guard (migration 0009).** A row trigger `project_write_guard` on every Project-bound table (Tickets, comments, Sprints, Milestones, labels, workflow, calendar, rules, pins, mirrors, dependencies, schedules and the rest of the list in `database/migrations/0009_after_v0_6_0.sql`) calls `penfii.require_project_writable`, which takes a shared advisory lock on the Project and raises `PA409` (archived) or `PA410` (trashed); the server answers `409 project_archived` or `409 project_trashed`. The lifecycle command takes the same lock exclusively (retrying for up to five seconds, so it never queues writers behind it), so a write is either before the command or refused after it; no write lands in a Project that was archived a moment earlier. A test (`every_table_with_a_project_is_guarded_or_reviewed`) fails when a table with a `project_id` has neither the trigger nor a reviewed reason.
- **Permanent deletion and the retired prefixes (migration 0010).** A Project or channel is deleted for good in one transaction (`penfii_core::space_purge`): explicit ordered deletes, because the foreign keys do not cascade, and a test (`every_table_below_a_project_is_handled_by_the_purge`) fails when a migration adds a table below a Project, channel or conversation that the purge has not decided about. The purge names its Project in the transaction setting `penfii.purging_project`, which lets `require_project_writable` pass for that one Project only (another Project, or any write outside the transaction, is still refused). A Project's ticket prefix goes to `retired_project_prefixes`, and a trigger refuses it for any later Project, whatever the spelling. The deletion of an object that has no foreign key (favorites, recent visits, subscriptions, reminders, drafts, doc references and automation runs) is part of the same transaction; files are retired only when nothing else names them, and the storage consumer removes the objects after the commit; the search and socket consumers get one event per removed row. The audit log keeps the entry (`project.purged`, `channel.purged`) with the name, the prefix and the counts, and never the name of a private channel. **Do it at a quiet time for a large Project.** The deletion first locks every Project that is linked with it (one that shows a Mirror of its Tickets, holds a dependency or a pin on them, or had one of them before a move), so until it ends, seconds for tens of thousands of Tickets, writes to Tickets of those Projects wait; one that waits longer than 5 seconds is refused with a `503` that may be tried again. Reading goes on.
- **The automatic clean-up (migration 0010).** `workspace_trash_settings` has no row until an owner or admin saves one, so an upgrade never turns it on. The sweeper starts shortly after the server and then runs hourly (the setting promises no time); each item is taken with `FOR UPDATE SKIP LOCKED` after the setting is read again under `FOR SHARE`, so a restore in progress, a second server and a setting turned off meanwhile all win over the sweep. It leaves an item whose private channel still has Tickets (counted as held), records the last run in the setting row, and writes the audit entry `workspace.trash_cleanup_failed` when an item failed. `PENFII_TRASH_RETENTION_DAYS` still governs only Tickets.
- **What the commands write.** Each command writes an audit entry (`project.archived|unarchived|trashed|restored`, `channel.*`; the data names the previous and the new state and, for a private channel, no name) and an event of the same kind, and publishes `Space` notices to the people who see the place and `Access` notices (which end open sockets) to its people on trash and restore. Nothing is removed from the database: a restore returns the same rows.
- **Background work.** The automation worker cancels a queued run of a closed Project (`CANCELED`, `project_archived` or `project_trashed`) and a step that meets the guard mid-run ends the run the same way, without counting a failure; schedule passes move their position forward without queuing. The Sprint archive scheduler and the ticket trash sweep skip closed Projects and take them up when they are open again.
- **Recovery.** The lists of Projects without an admin, channels without a manager and a person's offboarding impact include archived and trashed Projects (channels of a trashed Project wait for its restore), so nothing is left without an owner.
