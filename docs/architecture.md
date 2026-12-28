# Architecture

Penfii is a PostgreSQL-backed server, a single-page web app, and the services around them. This page is an overview for contributors and operators; the code is the reference.

```
 browser ──► web (Caddy, serves the app) ──► core-api ──► PostgreSQL   (source of truth)
                  /v1  /oauth  /mcp           │  ├─────► OpenSearch   (search index, derived)
                  /.well-known /healthz       │  └─────► MinIO / S3   (file bytes)
                  /readyz                     └ background workers (events, reminders, Sprint archive, trash) in the same process
 AI client ─► /mcp (optional) ───────────────┘
 operator ──► admin-cli ───────────────────────► PostgreSQL, OpenSearch
```

## Repository parts

| Path | Role |
|---|---|
| `server/apps/core-api` | The server binary: HTTP API, WebSockets, event consumers, reminder scheduler, scheduled Sprint archive, trash sweep. Does not migrate: it checks that every migration of this build is applied and unchanged, and refuses to start otherwise. It does not notice the migrations of a newer release. |
| `server/apps/admin-cli` | Operator commands (see [Operations](operations.md)). |
| `server/crates/core` | Domain logic and all SQL, one module per area (identity, work, docs, search, files, ...). |
| `server/crates/http-api` | The axum router and the mapping between HTTP and the domain. |
| `server/crates/mcp` | The MCP operation catalog, tool handlers, Resources and the `subscriptions/listen` streams. |
| `server/crates/contracts` | Request and response types. |
| `server/api/openapi.json` | The API description, maintained by hand. A test fails when a route is missing or extra, or when a type in `crates/contracts` and the schema of the same name disagree. |
| `server/tests` | Integration tests that run the real router against PostgreSQL and OpenSearch. |
| `database/migrations` | The schema as numbered SQL files, compiled into the server binary. |
| `client/apps/web` | The Vite entry point. |
| `client/packages/client` | The React app: routes, pages, layout, feature modules (chat, work, docs, admin, ...), translations, design components. |
| `client/packages/api-client` | The `fetch` wrapper and one method per API call. |
| `client/packages/contracts` | The API types the client works with, `openapi.json` (a copy of the server's file that a test holds the types to) and `src/generated.ts`, the types generated from that copy. |
| `docker/` | Compose stack and the Dockerfiles for the server, the web app (Caddy) and OpenSearch with the Korean analyzer. |

## Rules that hold it together

- **PostgreSQL is the source of truth.** OpenSearch is derived data, rebuilt with `admin-cli search-reindex`. File bytes live in S3-compatible storage; PostgreSQL holds their metadata.
- **Permissions are decided by the server, from PostgreSQL, on every request.** There is no permission cache and the client is never the check. Things a person may not see are "not found", not "forbidden". Search results are re-checked against PostgreSQL before they are returned.
- **Commands own their transaction.** A command function in `crates/core` begins and commits its own transaction; helpers it calls must not start another (a code convention).
- **The schema is applied by `admin-cli migrate`, not by the server.** `admin-cli migrate` applies pending files from `database/migrations` with the schema owner's credential (`PENFII_MIGRATION_DATABASE_URL`) under a PostgreSQL advisory lock, each in a transaction (unless the file says `-- no-transaction`), and records them with a checksum in `penfii._sqlx_migrations`. In the Compose stack the one-shot `db-setup` service runs it (after `admin-cli db-provision`) before core-api starts. core-api and every other `admin-cli` command use the runtime role, only read the history, and refuse to start or run when it is behind this build.
- **Same origin.** The web container serves the app and forwards `/v1` (HTTP and WebSocket), `/oauth`, `/mcp`, `/.well-known/*`, `/healthz` and `/readyz` to core-api, so the browser sees one origin. The client uses relative URLs and needs no configuration.
- **Event consumers.** Domain events are stored in PostgreSQL (`domain_events`) and delivered to consumers (Inbox, Watch, search) with retries; a delivery that fails too often becomes `DEAD` and can be retried by an operator.
- **Live updates are single-instance.** The notices that tell open sockets to look again (chat, ticket boards, Inbox, Space) travel on a broadcast inside the core-api process that handled the change; the MCP `subscriptions/listen` streams listen to the same broadcast, re-check the person and the token before every notice and look at the Project change feed every 30 seconds to catch a change whose notice they missed. Everything else keeps its state in PostgreSQL (see [Running more than one core-api](operations.md#running-more-than-one-core-api)).
- **A person who drops out of an audience is told on every socket they hold.** An open Doc page checks the person on each notice about the page (who may read it, its participants, a Version, a deletion, an edit), so a change of the page's audience reaches the page within about a second, on a phone as on a desktop: the page shows the "cannot be opened" screen with the person's own text and nothing of the page. A change of the person (a Project role, a Team, a Team's part in a Project, membership of the Workspace, the Workspace role) publishes an access notice that ends their sockets, and a socket that comes back is refused when the page is no longer theirs. `server/tests/integration/api/doc_audience.rs` makes each cause through the API and checks both. Archiving or restoring a Team does not change who reads a channel but whether it is writable: the event consumer `team_live` tells the Team's members and everyone in its channels to read their Space again (it carries the Team's `archivedAt`), so an open channel page swaps its composer for the read-only notice and back, keeping the typed text (`server/tests/integration/api/team_archive_live.rs`).
