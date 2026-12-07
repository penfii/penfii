# Operations

Day-to-day tasks for someone who runs a Penfii instance. For installing and updating, see [Self-hosting](self-hosting.md); for settings, see [Configuration](configuration.md).

## `admin-cli`

`admin-cli` is the operator tool. `migrate` and `db-provision` use their own credentials. Every other command uses `DATABASE_URL` (the runtime role) and does not migrate; if the schema is behind this build, the command stops and tells you to migrate. With the Compose install, run it from `docker/`:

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
| `user-set-email --email --new-email` | Change an account's e-mail address when the person cannot (the server sends no e-mail). The new address is **unverified**: the account signs in with it, but no password reset is mailed to it until the person confirms it from their account page (which needs e-mail on). Closes waiting e-mail changes and reset links; sessions stay. Written to the audit log |
| `user-disable --email`, `user-enable --email` | Disable or enable an account when no workspace owner can. Disabling ends its sessions and connected apps for good: enabling it again brings none of them back. Disabling lists the projects it leaves without an admin; it is never refused for that |
| `search-status`, `search-reindex [--kind]` | Inspect or rebuild the search index |
| `events-dead`, `events-retry [--consumer \| --event \| --all]` | Inspect or retry event deliveries that were given up on |
| `docs-collab-status [--page]`, `doc-collab-reset --page` | Inspect or reset the live co-editing state of docs pages |

### Two-step verification and backups

Authenticator secrets are encrypted (AES-256-GCM) with `PENFII_MFA_ENCRYPTION_KEY` when it is set, and otherwise with a random key stored in the database (`penfii.mfa_instance_key`). Recovery codes are stored only as hashes. What that means for backups:

- **Without `PENFII_MFA_ENCRYPTION_KEY`** the key is in the database, so a database dump or restore brings everything needed and nothing more has to be saved, but a stolen dump also holds the key next to the secrets. Treat the dump as sensitive either way (it holds every password hash and session record).
- **With `PENFII_MFA_ENCRYPTION_KEY`** the dump alone cannot open the secrets, and the key becomes **a secret you must back up separately** (the restore rehearsal's `source.env` copies your `.env`, which holds it). Secrets sealed under a key you no longer have cannot be read: those accounts fail closed (the password plus a recovery code still signs in; a code from the authenticator is refused and an error naming the account is logged) and the way out is `user-mfa-reset`. Setting the variable later does not lose anything: secrets already made keep opening with the database key, which stays in the database.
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

## Health checks

Both are served by core-api and are reachable through the web container.

- `GET /healthz`: liveness. The process answers; nothing else is checked.
- `GET /readyz`: readiness. `200` while PostgreSQL answers. With search configured, an unreachable or red OpenSearch is reported as `"status": "degraded"` (still `200`; chat, projects and docs keep working). With object storage configured, `checks.storage` is `unavailable` when it does not answer a metadata request for a key that is never written (nothing is read or written), which also marks the instance `degraded`. `503` when PostgreSQL does not answer. The checks run at the same time and each gives up after 2 seconds, so the answer comes well inside the 5-second timeout of the Compose health checks even when every service hangs.
- **When the object storage is down**, everything but files keeps working. Opening or downloading a file the person may read answers `503 storage_unavailable` (the web app and MCP say the storage is temporarily unavailable, try again), not "not found"; a readable file whose object is missing is logged and answered `500`. Unknown or unreadable files return `404`. The server log names the cause (`object storage unavailable for this request`) with the endpoint, which the client never sees. When the storage is back, the same request works again without a restart.

`/readyz` also says how far the event consumers are behind: `checks.workers` is `ok`, `degraded`, or `unknown` (no reading yet, in the first minute after the start), and `receipts` carries `oldestWaitingSeconds` (the oldest delivery that is due and not done, per consumer), `dead` (deliveries given up on) and `takenAt`. The instance is `degraded` when a due delivery has waited more than 5 minutes or a delivery is `DEAD`; the status code stays `200`, so a health check never restarts the container for it. The numbers are read once a minute by a background task and kept; a request does not read the receipts table (it is never emptied). Use `/readyz` as a readiness probe only, never as a liveness probe (Kubernetes: `/healthz` for liveness).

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

What is never written to the log: tokens, the `Authorization` header and OAuth codes, invitation secrets and links, short-lived transfer credentials, the body of a request, the address with its query string, and the text of messages and documents. The client address and the User-Agent are not written either, unless you set `PENFII_DIAG_CLIENT_INFO=1`; they are personal data, so turn that on only to follow a problem, and note that the log's own retention then applies to them. The line is for operations; the audit log and the MCP call history keep their own contracts, and a log that cannot be written never fails a request. Logs of a reverse proxy or of the client are outside what Penfii controls.

## Background workers

The workers (event consumers, reminders, Sprint archive, retention, sweepers, search upkeep, the co-editing owner) run inside core-api; `PENFII_WORKER=0` stops them in one process.

- **A panic inside one unit of work is that unit's failure.** One event that panics in a consumer is recorded like an error (`last_error_code` is `panic`), is retried with the usual delays, and becomes `DEAD` after 12 attempts (`admin-cli events-dead`); the other events and consumers go on. A panic in one pass of a reminder, Sprint-archive, retention, sweeper or search pass is logged as an error and the pass is retried at the next tick; a Sprint whose archive panics stays scheduled and does not stop the other Sprints.
- **A panic that gets out of a worker's loop ends the process.** core-api logs it as an error with the worker's name, shuts down in the usual order (HTTP, workers, co-editing, database pool, within the 10 seconds of a stop) and exits with a non-zero status. Nothing restarts a worker inside the process: the container runtime does (`restart: unless-stopped` in the Compose stack). Every panic of the process is also logged through the log with its place (`panic` at `error`).
- **What to watch.** A restarting core-api shows as a rising restart count (`docker ps`, `docker inspect`) and an error line naming the worker. If it restarts again and again, the cause is data that makes a worker's loop panic every time: read the panic line, fix or remove the data. A process started without a restart policy (a bare binary) simply stays down. Requests in flight are cut when the process ends; delivery, leases and co-editing recover on the next start by design.
- A panic in a request handler is not a worker failure: that request is answered `500 internal` and logged (the process keeps running); a panic while sending a Web Push or a password-reset mail is logged and nothing else.
- **Stopping.** The order is: HTTP stops taking connections and finishes its requests (4 s), the workers stop (3 s), the Web Pushes already on their way get 1 s and the rest are cancelled (a push is best effort; the Inbox item is there either way), the co-editing rooms are written, and the database pool closes, all inside the 10 seconds Docker gives a stop. At most 64 batches of pushes are on their way at once; a batch that comes while 64 are still being sent is dropped with a warning.

## Search

PostgreSQL is the source of truth; the OpenSearch index is derived data and can always be rebuilt (`admin-cli search-reindex`).

- **Without OpenSearch**, core-api starts, logs a warning, and content search answers `503 search_unavailable`. Finding people, teams, projects and channels comes from PostgreSQL and keeps working.
- **Keeping the index right.** Index updates are an event consumer: while OpenSearch is down, a delivery is retried up to 12 times with growing delays and then marked `DEAD`. A background task also rebuilds any index that is missing or has an old mapping (an upgrade that changes how text is analyzed does this once on start-up: the old index keeps answering until the new one is promoted, and the previous generation is kept until the next rebuild). After an outage, or after changing the analyzer, run `admin-cli search-status` and, if needed, `admin-cli events-retry --consumer search` or `admin-cli search-reindex`.
- **One kind rebuilt on upgrade.** When a release changes which objects one kind holds, only that kind is rebuilt once on start-up, the same way (its index name carries the new version). The file index is rebuilt this way after the upgrade that adds files in Doc pages and on Doc comments; until the new index is promoted those files are not found, and nothing else changes. `admin-cli search-status` shows the progress; `admin-cli search-reindex --kind file` starts the same rebuild by hand.

### Search index prefix

Index names are `<prefix>-v<mapping>-<kind>-<time>` with an alias `<prefix>-<kind>`. The prefix is the only thing that keeps two environments apart on one OpenSearch, so give each environment its own `PENFII_OPENSEARCH_INDEX_PREFIX`.

- Each index records which database made it. If another database's indices already use the prefix, core-api refuses to start (`search_prefix_in_use`) rather than write into them. The same happens after you drop and recreate a database: delete the old indices (`curl -X DELETE '<opensearch-url>/<prefix>-*'`) and let the index build again.
- Changing the prefix leaves the old indices alone; delete them yourself when they are no longer needed. The new prefix is built from PostgreSQL on start-up.
- `admin-cli search-status` prints the prefix in use, this database's owner id and the state of each index. core-api logs the prefix at start-up.

## Database timeouts

The runtime role's sessions use `lock_timeout` 5s, `statement_timeout` 30s and `idle_in_transaction_session_timeout` 60s (`admin-cli db-provision` sets them with `ALTER ROLE`). They are an operating baseline for a pool of about ten connections, not PostgreSQL defaults: a lock wait or a runaway statement should free the connection instead of stalling every request. There is no global `transaction_timeout`. The owner role that runs migrations is not given these limits.

The runtime role can append to and read the audit log (`penfii.audit_entries`) but cannot update, delete or truncate it, and it can read the migration history but not write it. `admin-cli migrate` and `admin-cli db-provision` both apply these limits and are safe to repeat, so an installation that upgrades or is restored gets them on its next run. An installation whose only role owns the tables (from before the owner/runtime split) is not limited this way until it runs `db-provision` with a separate runtime role.

A statement that is supposed to run longer sets a higher limit inside its own transaction with `SET LOCAL`. The paths that hold a transaction across more than one statement today are bounded batches: event consumers take 50 receipts, the unbound-upload sweep takes 200 files, trash purge takes a limited number of tickets, and a search reindex reads one page of ids at a time. None of those is given a higher limit; a page that cannot finish in 30 seconds fails and is retried rather than holding a connection. A lock that is not granted in time (`55P03`), a deadlock (`40P01`) and a connection the pool could not get are answered to the client as HTTP 503 `db_unavailable` with `{code, message}` only: no `Retry-After`, no SQLSTATE, no table name. A statement cancelled by `statement_timeout` (`57014`) stays an internal error (HTTP 500). The server does not automatically retry requests. A command that records its own idempotency key could be retried on `40P01` or `40001` only; none is retried today, because those errors are not something the current transactions produce (writes are not `SERIALIZABLE`, and lock order is the application's).

## Event deliveries that were given up on

A consumer (Inbox, Watch, search, and `storage`, which deletes a retired file's object) tries an event up to 12 times. For a consumer that works outside the database, each claim counts, including a claim that happens because the previous worker's lease ran out without a report; a worker that keeps dying reaches `DEAD` instead of being claimed forever. A failure of the handler does not add another count on top of the claim. For a consumer whose work is only rows, the count goes up when the handler fails, inside the same transaction. After 12 the delivery is `DEAD` and the others carry on. Nothing is removed. `events-dead` prints that count.

```sh
admin-cli events-dead                         # list them
admin-cli events-retry --consumer inbox       # or --event <id>, or --all
```

`events-retry` only changes `DEAD` deliveries back to pending with new attempts, and a running core-api picks them up. Consumers are safe to run twice for the same event.

## Co-editing

The server has a live co-editing socket for docs. It keeps its rooms in the memory of one core-api process; the process that holds the PostgreSQL advisory lock owns them. A second instance answers co-editing sockets with `503 collab_unavailable`, and has the other limits listed in [Running more than one core-api](#running-more-than-one-core-api). `admin-cli docs-collab-status` shows how far each page's live state is ahead of PostgreSQL and which pages the server refused to store; `admin-cli doc-collab-reset --page <id>` starts a new live lineage from the last stored content (edits not yet written to PostgreSQL are lost). The shipped web app does not use this socket yet; see [Known limitations](known-limitations.md).

What the rooms hold in memory is bounded, so a slow database or a client that stops reading cannot make the process grow without end:

- **Open pages.** At most `PENFII_DOC_COLLAB_MAX_ROOMS` pages are open at once, counting pages that are still being loaded and pages that are closing (they write what they have first). Opening one more page is answered with `1013` (try again later). Several people opening the same page at once load it once.
- **Queues.** Frames that wait for a page, and apart from them edits that wait to be appended to the update log, are limited to `PENFII_DOC_COLLAB_ROOM_QUEUE_BYTES` per page; what is queued for one socket, in each direction, to `PENFII_DOC_COLLAB_CONNECTION_QUEUE_BYTES`. A frame that does not fit is not taken: the socket that sent it, or the socket that does not read, is closed with `1013`. Nothing is dropped silently and nothing is reported as stored that is not: the client keeps its edits, reconnects and sends what the server lacks in the usual sync. The other people on the page go on. A socket that takes nothing for 60 seconds is closed.
- **Notifications from requests** (a title, comment, permission change or deletion of the page) never wait for a busy page: they are noted on the page and handled when it gets to them, several of one kind as one.
- **What to watch.** A full queue is logged at `warn` as `doc_collab_inbound_queue_full`, `doc_collab_outbound_queue_full` or `doc_collab_persist_queue_full` with the page and the queued and allowed bytes. Now and then one is a client on a bad network; many, together with `doc_collab_persist_failed`, mean PostgreSQL is slow or failing.

## Running more than one core-api

The supported install runs **one** core-api. A second one starts and serves requests, but these things are per process, and a person connected to the other instance feels them:

- **Live notices.** When something changes (a message, a ticket, an Inbox item, a person's channels), the process that handled it sends a notice on a broadcast in its own memory, and only the sockets connected to that process get it. A person on another instance sees the change when their client next reads (a reload, a reconnect, the window regaining focus), not live. The conversation socket repairs a gap on the next notice it does receive; the Project board socket and the user socket have no replay. An Inbox item is announced by the instance that processed its delivery, which may not be the one the person is connected to. Sticky sessions do not help for that reason.
- **Co-editing** has one owner (the instance that holds the PostgreSQL advisory lock); the others answer `503 collab_unavailable`.
- **The `/mcp` rate limit** is counted per process: with N instances a grant can make N times the calls per minute. (The sign-in throttle is kept in PostgreSQL and is shared.)
- **Workers** can run on several instances: event consumers claim deliveries with a lease, reminders, scheduled Sprint archives and the unattached-upload sweep take their rows with `SKIP LOCKED`, the trash sweep re-checks each ticket under its row lock, and the MCP retention purge only deletes what is old. Search upkeep has no lock: two instances may build the same index at once, which is harmless (writes carry versions) but does the work twice. `PENFII_WORKER=0` turns the workers off in an instance that should not run them. `/readyz` reports the receipts, which are in PostgreSQL, so every instance says the same.

Carrying the notices between processes (for example through PostgreSQL `LISTEN/NOTIFY`) is not done; it would change the sockets' receive path and the event workers' wake-up (they poll every half second today), and it is the step that would make more than one instance a supported install.

## Workspace administration

Workspace roles are `OWNER`, `ADMIN` and `MEMBER`. Owners and admins manage the workspace in the web app under *Workspace administration*: members and roles, removing members, invitations, team membership and the audit log. Ticket trash and purge are in a project's settings.

The server decides every request from the person's current membership in PostgreSQL, so a change takes effect on the next request; open sockets close when a person's access changes. Sensitive actions (removing a member, disabling an account, purging a ticket, changing MCP policy) need a recent password entry (`PENFII_REAUTH_WINDOW_SECONDS`). Disabling an account ends all its sessions and OAuth grants at once and blocks sign-in. Only an owner invites or grants `OWNER` or `ADMIN`.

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

**Visibility.** Making a private channel public is the manager's alone: it shows what was said before to people who could not read it. Making a channel private is for the people who run it (a Project's admin, the manager, and a workspace owner or admin for a public workspace-wide channel); whoever does it and is not in the channel loses it themself. A change of visibility neither makes nor removes a membership: people who are in the channel stay, a public channel's other readers (its Project's people, or the workspace) read it only by the public rule, so turning it private closes it to them and turning it public opens it to them. They see the change without reloading, and the audit log records it as `channel.visibility_changed` with who did it and whether they were in the channel. A channel's Project and Team are fixed when it is created.

**Projects and the channels in them.** The access to a Project's channels follows the person's part in the Project. When a person stops taking part (their direct role is removed, the Team that gave them the role is unlinked or loses its role, or they leave the Team), their memberships of the Project's channels, private and public, and with them any manager role, are taken away in the same change; if they still take part another way they keep them. Taking part again brings none of it back: a private channel has to be opened to them again, a public one is open by the Project. A channel membership left by an older version for a person who does not take part is not a way in either: it grants no reading, writing or role, and the upgrade removes it. This can leave a private channel without a manager; it is never refused for that and the channel is listed below. The audit entry of the change (`project.grant_removed`, `project.team_unlinked`, `project.team_participation_set`, `team.member_removed`) records how many channels were cleared and which were left without a manager.

A private channel with no active manager, whatever the cause (it never had one, its managers were removed or disabled, or a public channel without a manager was made private), is listed under *Workspace administration* in **Private channels without a manager**. A workspace owner or admin can **name a manager** for one: the one named becomes its manager and can read it, which the confirmation says, nothing is promoted automatically, and only a private channel without an active manager can be recovered this way (`409 channel_has_manager` otherwise). Naming gives the owner or admin no access; naming themself is allowed and is the one way they get any. The audit log records it as `channel.manager_recovered`, with whether it opened the channel to someone who could not read it. A manager whose account is enabled again is a manager next to the one named in the meantime; nothing is tidied up. A public channel can have no manager: it is not listed and there is nothing to recover, and in it only a manager can delete other people's messages, so with none nobody can; a workspace owner or admin and a Project's admin get no moderation power there. A separate policy for moderating public channels is not written yet.

The audit log covers membership and role changes, account disabling and enabling, invitations, team membership, ticket trash, restore and purge, and project designation and OAuth entries. Invitation tokens are never written to it. An entry made through an MCP client is the person's, and says which client: its data has `via: "mcp"` with the grant, client and call ids, and the web app shows the client's name next to the person.
