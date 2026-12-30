# Development

How to run Penfii from source, run the checks, and change the schema or the API. For the shape of the code, see [Architecture](architecture.md); for how to submit a change, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Prerequisites

- **Rust**, in the exact version pinned by `server/rust-toolchain.toml` (rustup installs it on first use).
- **Node.js 22** and `npm`. CI uses 22.24.0 (the version of the web image); the tests are known to behave differently on other versions.
- **Docker**, for the dependencies below and for the full test suite.
- `make`, and `python3` (used by the third-party notices check).

## Run the server

The server needs PostgreSQL, S3-compatible storage and OpenSearch with the `nori` plugin. `make run` expects three containers with these names. The credentials are for local development only.

```sh
docker run -d --name penfii-pg --restart unless-stopped \
  -e POSTGRES_DB=penfii -e POSTGRES_USER=penfii -e POSTGRES_PASSWORD=penfii \
  -v penfii-pg:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 postgres:17.12-trixie

docker run -d --name penfii-minio --restart unless-stopped \
  -e MINIO_ROOT_USER=penfii -e MINIO_ROOT_PASSWORD='<choose one, 8+ characters>' \
  -v penfii-minio:/data -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 \
  pgsty/silo:RELEASE.2026-12-26T00-00-00Z server /data --console-address :9001

cd server
make opensearch     # builds docker/opensearch once and starts it on 127.0.0.1:9200
make run            # core-api on 127.0.0.1:8080
```

`make run` reads the object storage credentials from the running `penfii-minio` container, sets development values for the required limits, applies the migrations to the database in `DATABASE_URL` (default `postgres://penfii:penfii@127.0.0.1:5432/penfii`), and turns on `PENFII_DEV_SEED`; invitation links are shown in the web app (copy them), and `PENFII_SMTP_*` in `server/.env.local` turns e-mail on. If a file `server/.env.local` exists (it is git-ignored) it is loaded first, for settings such as an external sign-in provider.

**The development seed.** In a debug build, with `PENFII_DEV_SEED=1`, the server creates a demo workspace (`OurSpace`) with `alice@ourspace.dev` as owner and three more members, and a second workspace, all with the password `1234`. Set `PENFII_DEV_SEED=0` to skip it. A release build never seeds.

**Without the seed**, create the first account once:

```sh
export DATABASE_URL=postgres://penfii:penfii@127.0.0.1:5432/penfii
cargo run -p admin-cli -- bootstrap \
  --email owner@example.com --display-name Owner --workspace-name Penfii --time-zone Asia/Seoul
```

The command asks for the password (not shown); in a script use `--password-stdin`. `--password <value>` still works but leaves the password in the shell history and the process list.

### Resetting a development database

The migration history is recorded in `penfii._sqlx_migrations`. A database made by a development build from before the schema was consolidated into `0001_initial.sql` has tables but no history, and the server refuses to start on it. To start over, recreate the database, or:

```sh
psql "$DATABASE_URL" -c 'DROP SCHEMA penfii CASCADE'
```

then start the server again. Also delete the matching `<prefix>-*` OpenSearch indices (see [Operations](operations.md#search-index-prefix)); the index records which database made it.

## Run the web app

```sh
cd client
npm ci
npm run dev        # http://127.0.0.1:5173
```

The dev server proxies `/v1` (including WebSocket upgrades), `/oauth`, `/mcp`, `/.well-known`, `/healthz` and `/readyz` to `http://127.0.0.1:8080`. API calls use relative URLs, so the client and the server share one origin from the browser's point of view and there is nothing to configure. `PENFII_ALLOWED_ORIGINS` defaults to the dev server's origins.

A build with `VITE_PREVIEW_CONTENT=1` fills some lists with demo content for screenshots. A real workspace never shows it; do not use it in production.

## Run the whole stack from source

The Docker Compose stack in `docker/` builds the server and web images from this checkout; see [Self-hosting](self-hosting.md). Use it to test the image build, the Caddy configuration or the stack as an operator sees it.

Its PostgreSQL is not published on the host, as in a real installation. Open a shell in it with `docker compose exec postgres psql -U penfii penfii`. To reach it from a tool on your machine, put a `docker/compose.override.yaml` next to the Compose file (it is git-ignored and Compose reads it on its own) with a port other than 5432, which `penfii-pg` above uses:

```yaml
services:
  postgres:
    ports: ["127.0.0.1:55432:5432"]
```

## Checks

Run the checks of the part you changed while you work. Before a branch is merged, run the whole CI on its last commit:

```sh
make ci                 # every job of .github/workflows/ci.yml on a clean clone of HEAD (REF=<commit> for another)
make ci-status          # passes only when HEAD has a passing record for exactly its tree and nothing is uncommitted
```

Each CI job is one script in `scripts/ci/` (`server-quick`, `server-deny`, `server-test-shard` 1 and 2 and `server-test-proofs`, `client-check`, `client-audit`, `contract`, `docker`, `gitleaks`, `supply-chain`). GitHub runs them one job per runner; `make ci` (`scripts/ci/local.sh`) runs the same scripts on a clone of the commit that holds the whole history, so a stray untracked file or an uncommitted change cannot make it pass. It needs Docker, rustup and the network (advisories, `npm audit`, image bases, the Grype database). It writes `.git/penfii-ci/<commit>.json` (commit, tree, each job's result and seconds, CPU, memory, Docker, Rust and Node versions) and the logs of each job next to it. A record is only for its commit and tree: after an amend, a rebase or any new commit, run `make ci` again. `JOBS="contract gitleaks" make ci` runs only some jobs; such a record never counts as a pass.

How close it is to GitHub: the two server shards and `client-check` each run on 4 CPUs of their own (`taskset`, like a 4-vCPU runner), with 4 test threads per shard and 2 vitest workers; the other jobs share the remaining CPUs. The test binaries are built first with every CPU, and Cargo's build caches live in `~/.cache/penfii-ci/build-*` (GitHub restores one with rust-cache). As on GitHub, incremental compilation is off (`CARGO_INCREMENTAL=0`): a run compiles the workspace crates of a fresh clone anyway and reuses only the dependencies, and the caches are removed and rebuilt when `Cargo.lock` or `rust-toolchain.toml` changes, so they do not grow from commit to commit. The `target-*` directories of the earlier layout are not used and not removed by the script. The PostgreSQL and OpenSearch containers and the image builds run in Docker without a CPU limit, as on GitHub. The image builds pull fresh bases, but reuse Docker's local layer cache (keyed by content, so a reused layer is the same build of the same files) and refresh the security-update layer once a day instead of on every run. What a laptop cannot match exactly: the runner's CPU speed and its OS (`ubuntu-24.04`; WSL 2 or another Linux here), a cold cache and the network. The runner's CPU can be several times slower than a workstation's: a client test that took 1.25 s here reached vitest's 5 s timeout there. A test does the work its check needs (a cache limit is checked with made-up entries, not megabytes of real input), and a race is reached by controlling the order, not by timing, so the speed of the machine does not decide whether it passes. The container scan step is report-only in both: it fails when the scan is incomplete, and that failure is recorded without failing the run. No check retries a failing test.


### Docker Hub's download limit

`make ci` pulls base and test images. Docker Hub limits anonymous downloads per network address (100 in an hour here), so several runs in a row can fail with `toomanyrequests` whatever the code is; `make ci` then says which jobs met it. See what is left (the request itself does not count):

```sh
token=$(curl -fsS "https://auth.docker.io/token?service=registry.docker.io&scope=repository:ratelimitpreview/test:pull" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["token"])')
curl -fsSI -H "Authorization: Bearer $token" https://registry-1.docker.io/v2/ratelimitpreview/test/manifests/latest | grep -i ratelimit
```

Wait until enough downloads are left, then run the **whole** of `make ci` again: a partial run never counts. Nothing retries it on its own.

### Server (`server/`)

```sh
make help          # lists the targets
make tools         # once: the pinned cargo-deny and cargo-shear
make quick         # rustfmt check, clippy (warnings are errors), licenses, unused dependencies, notices; no containers
make deny          # cargo-deny: RustSec advisories, licenses, banned and unknown sources (needs the network)
make integration   # the whole test suite in throwaway PostgreSQL 17 and OpenSearch containers
make check         # quick + deny + integration (all shards in one run); `make ci` at the root runs CI's two shards
```

Run it with 4 test threads, as CI does (`RUST_TEST_THREADS=4`; the default is one thread per CPU): every test's pool of 5 connections draws on one parent pool of 20 that `sqlx::test` shares in the process, so 4 tests at a time is what fits. With more threads (32 on a big workstation) tests wait for a connection, and a test that holds one while it asks for another can fail with `PoolTimedOut` after 30 s; that is the runner, not the code under test, and a test must therefore never hold a connection of its pool while it asks for a second one (the race tests of Automation use connections of their own for what they hold). The integration tests are one binary (`server/tests/integration/`). Each test is a `#[sqlx::test]` that gets a database of its own, created on the server named by `DATABASE_URL` and dropped when it passes; search tests use OpenSearch indices whose prefix is derived from that database. They need a server that allows `CREATE DATABASE`, so **never point them at a database you care about**. `make integration` (and `make check`) start their own containers on random ports and remove them afterwards. `make test` runs against a server you name with `DATABASE_URL` and `PENFII_TEST_OPENSEARCH_URL` and refuses port 5432.

### Client (`client/`)

```sh
make help
npm ci                  # or: make install
make quick              # typecheck, lint, knip, tests and license check with your local Node
make check              # what CI does, in a Node 22 container on a clean copy: npm ci, licenses, generated types, typecheck, lint, knip, tests, build, bundle budget, npm audit (needs Docker)
npm run contract:check  # or: make contract (see "Changing the API")
npm run budget          # or: make budget, after `npm run build`: first-load JavaScript size (see below)
make e2e                # end-to-end tests in a disposable Compose stack
```

There is no formatter. Strict `tsc` is the main check; ESLint (`client/eslint.config.js`) keeps a few bug-class rules (rules of hooks, floating or misused promises, TanStack Query) and Knip (`client/knip.jsonc`) fails on unused files, exports and dependencies, including code that only tests use. Tests run under jsdom and must not open real sockets or networks. A test whose mock leaves a query unanswered fails ("Query data cannot be undefined"): make the mock return what the API returns.

**Test order.** `npm run ci` (so `make check`, `make ci` and GitHub's `client-check`) runs the unit tests in a shuffled order whose seed is the first 8 hex digits of the commit as a number (`client/scripts/unit-tests-ci.mjs`; `scripts/ci/client-check.sh` passes it in as `PENFII_UNIT_TEST_SEED`). The same commit always runs in the same order, and other commits try other orders, so a test that only passes after the tests before it is found; there is no random seed and no retry. The log prints the seed: reproduce a failure with `npm test -- --sequence.shuffle --sequence.seed=<seed>`, adding the failing file to narrow it down (vitest shuffles the files and the tests inside each file; one file alone with the same seed usually fails the same way). Fix the leak (state a test leaves in a module, a timer that fires after cleanup, a mock not reset), not the order. `npm test` without these options keeps the written order.

**On Windows** the client checks run on a checkout with Git's default `core.autocrlf=true`, in a path with spaces or non-ASCII characters. Scripts and tests turn `import.meta.url` into a path with `fileURLToPath` and a path into a URL with `pathToFileURL`, never by hand. `contract:types:check` ignores only CRLF against LF in `generated.ts`; `contract:check` compares the two `openapi.json` files byte for byte, so they must share one line-ending rule: do not give only one of them an `eol` attribute in `.gitattributes`.

**Bundle budget.** `client/scripts/check-bundle-size.mjs` (run by `make check` after the build) fails when the JavaScript the first page needs (the entry and its modulepreloads, plus the larger language catalog) grows past the budgets written in the script, or when tiptap/ProseMirror, shiki or BlockNote are in it again. Keep a library that one screen needs behind a lazy import, and import a small helper from its own file, not from a barrel that also exports an editor.

### End-to-end tests (`client/apps/e2e`)

Playwright drives a real browser against the server built from the working tree. It covers flows like login, sockets, drafts and layout changes together. Run it separately from `make check` and GitHub CI.

```sh
cd client
npm ci
make e2e                                                      # fresh stack, Chromium
npm run e2e -- project-prefix.spec.ts fea193-198.spec.ts       # same isolation, selected tests
E2E_MULTI_USER=1 make e2e                                     # full Chromium suite and the three-engine scenario
E2E_RUNNER=host make e2e                                      # the browsers installed on this machine (npx playwright install)
```

The launcher needs Bash, OpenSSL, `setsid`, and Docker on the local Unix socket, with Compose 2.24.4 or newer. Each run gets its own project, build tags, networks, volumes, PostgreSQL, OpenSearch, object storage and Mailpit. Its two networks get a /26 each that the launcher picks from its own address pool (`E2E_SUBNET_POOLS`, default `172.30.0.0/16 172.28.0.0/16`; set it if one of those ranges is in use on your machine), picking again if Docker says a subnet is taken. Left to Docker, each network would take a whole /16 of the daemon's default pools (about 30 in all), and a few stacks next to each other ended in "all predefined address pools have been fully subnetted"; the daemon's configuration is not touched. `apps/e2e/test-networks.sh` checks the picking (CI docker job). Docker assigns loopback ports for the app and Mailpit. The launcher loads the checked-in example settings with generated credentials and a test Web Push key. It seeds both owners, the security accounts and the multi-user roles. It passes these endpoints and fixtures to Playwright regardless of any development `.env` or account overrides in the terminal. See [test settings](configuration.md#local-test-settings) for defaults.

**Reproducible profiles.** The normal launcher is the baseline profile: every invocation gets a new Compose project and empty database, with stable fixture names and counts recorded in `seed-state.txt`. Do not point this at an existing QA project. To measure behavior with deliberate load, first create that disposable stack with `E2E_KEEP_STACK=1 make e2e`; then use its loopback URL and explicit counts with `npm run -w @penfii/e2e seed:large-data -- --workspace <workspace-id> --projects 20 --channels 200 --tickets 1000`. The generator creates only `e2e-large-<tag>-*` projects, channels and tickets through the application API. It requires at least one generated project to create tickets, caps counts at 100 projects, 1000 channels and 5000 tickets, and prints the tag for cleanup. Remove those test-owned records through the app/API or remove the entire disposable Compose project with `apps/e2e/run.sh --clean <project>`; never run it against the shared QA deployment or delete accumulated QA data. Delay `/space` in a targeted Playwright spec with `page.route`; keep this delay scenario separate from the baseline profile.

**Browsers and fixtures.** `E2E_BROWSERS=chromium,firefox,webkit` adds the other browsers to the ordinary suite. By default (`E2E_RUNNER=docker`) the browsers run in the pinned Playwright image, in the test web container's network namespace. That keeps them away from the host's network: on the host, Chromium takes every container that starts or stops on the machine (another stack's seeding runs `admin-cli` dozens of times) for a network change, and fails requests that wait for a connection with `net::ERR_NETWORK_CHANGED`. With `E2E_RUNNER=host`, install the browsers and their system libraries locally, and run one stack at a time. Use `E2E_MULTI_USER=1` for the five-person scenario, which launches Chromium, Firefox and WebKit itself. It runs once under the Chromium project and needs all three engines. `E2E_MU_ENGINES=owner=webkit,member=chromium,member2=firefox` changes assignments for diagnosis. The mail-backed invitation, password reset, e-mail change and rejoin tests use the local SMTP catcher. The Web Push test can still skip an engine without Push support. The large Board scenario (`pfi271-3-large-board.spec.ts`) makes 600 Tickets; `E2E_LARGE_BOARD_TICKETS=3000 apps/e2e/run.sh pfi271-3` (from `client/`) runs it at its full size by hand. `E2E_MEASURE_TICKETS=1000 apps/e2e/run.sh pfi326-measure` (also 3000) measures what the Board, List, Timeline and Calendar cost at that size and writes the table to the run's folder; run it on a quiet machine, and apply its commit to an older build to measure that one the same way. `E2E_FAULTS=1 apps/e2e/run.sh pfi271-5-storage-down.spec.ts` runs the scenario with a stopped object store and a restarted `core-api`: `run.sh` then stops and starts those services of its own stack when the spec asks, so run that spec alone.

**Logs and cleanup.** Find the per-run directory under `client/apps/e2e/runs/` (private, 0700, git-ignored; `E2E_ARTIFACTS_DIR` inside the tests). It contains `source.txt` (commit, its tree, the tree of the working copy that was tested, the command and the stack profile), `stack.txt`, fixture counts, `playwright.log`, `report/` (HTML report), `playwright/` (traces, screenshots and error context of failures), `evidence/<spec>/<engine>/` (files a test keeps for review even when it passes, through `support/evidence.ts`), `engines/` (each engine's version), the multi-user journal if enabled, and the run record `run.json` with `summary.txt`: source, engines, Playwright version, arguments and non-secret settings, totals per engine, every skip grouped by its condition and every failure with its trace. Passwords and tokens are never recorded, but traces and screenshots can show test links and data: copy only what a report needs out of the folder and never commit it. A failure also preserves Compose status and logs.

**Skips.** Every reason a spec gives `test.skip` is registered in `apps/e2e/support/skips.ts` with its kind (`by-design`, `engine`, `profile`, `environment`), what covers the skipped behaviour instead, the gap that remains and the ticket that tracks it, if any. The summary at the end of every run lists the skips by condition. A skip with no reason, or with one that is not registered, fails the run: register a new skip in the same change, with its justification.

**Choosing specs for a change.** `npm run -s select -w @penfii/e2e` (in `client/`) lists the specs a change should run, each with the reason, from `git diff dev...HEAD` plus uncommitted changes (`--base`, `--head`, explicit paths and `--json` are accepted). It answers FULL (the whole suite in three engines with `E2E_MULTI_USER=1`) for access rules, migrations, events, the HTTP layer, the API contract and client, the app shell, router, realtime, shared UI, i18n, the Markdown editor, the E2E harness, and for any path no rule knows. It is advice for a targeted run while working: it does not change the release gate and never skips a full run. When a change reaches further than its paths say (a shared hook, a server rule used by many screens), widen the run.

**Stack profiles.** `E2E_STACK_PROFILE=no-vapid make e2e` starts the same disposable stack without a Web Push (VAPID) key, the state of a server whose operator has not set Web Push up; the default profile has a key. The tests that need the other profile skip with a registered `profile` reason, so a change to Web Push runs both. Retries are disabled (`retries: 0`), so the first failure remains the run result; if retries are ever enabled for diagnosis, use `trace: 'on-first-retry'` or `retain-on-failure` and keep the first-attempt artifacts even when a later attempt passes. Non-stack artifact directories older than 30 days are removed by a subsequent local launcher run; retained Compose projects are never aged out automatically. Copy evidence needed for an issue out of `runs/` first. External runs launched with `make e2e-external` also write under `runs/external-*` (or `E2E_ARTIFACTS_DIR`); they do not clean up or modify a remote stack. Normally the local launcher removes its containers, networks, volumes and image tags on exit, including on SIGINT or SIGTERM. Set `E2E_KEEP_STACK=1` to inspect the stack afterward. To clean a retained run, or one interrupted by a forced kill, use the project printed by the launcher: `E2E_MCP_ACCESS_TTL_SECONDS=<n>` makes the stack's MCP access tokens live `n` seconds (the default is one hour) for the expiry check `pfi113-token-expiry.spec.ts`; a run with it set is not for the other specs. `E2E_STACK_PROFILE=tls` is the stack behind a private CA (below).

```sh
apps/e2e/run.sh --clean penfii-e2e-<16 hex digits>
```

Cleanup requires the saved settings from that run. It does not prune the Docker build cache, affect other projects, or delete the run's logs.

**Release run.** `make e2e-release` runs the whole suite on the committed `HEAD` (it refuses uncommitted changes) in Chromium, Firefox and WebKit, each in two shards (`E2E_BROWSERS=<engine> apps/e2e/run.sh --shard=<n>/2`, default stack profile, browsers in the Playwright image), one after another; it takes about two and a half hours and needs `client/node_modules`. Each run's `run.json` and exit code are kept in `.git/penfii-e2e/<commit>/`. `make e2e-status [REF=...]` passes only when all six records are of that commit and tree, ran a whole shard and passed: another tree, a missing engine or shard, a narrowed run or a failure does not count. Nothing is retried; a new `make e2e-release` removes the earlier records of the commit and runs all six again. Do not change the working tree while it runs.

**External test stacks.** For an explicitly prepared disposable stack on loopback, run `E2E_BASE_URL=http://127.0.0.1:<port> make e2e-external`. Attach its local Mailpit API with `E2E_MAILPIT` and set account overrides only for that stack. To seed it, pass `E2E_EXTERNAL=1` and an explicit `COMPOSE` command for the test project. On an empty stack, `make e2e-seed` creates both owners and prints the Workspace ID. Pass that ID as `E2E_WORKSPACE_ID` to `apps/e2e/seed-security.sh` and `apps/e2e/seed-multi-user.sh`, or to `make e2e-seed` when seeding an existing Workspace. If a seed reports an existing account, check its membership, role and password before using it. These tests write data and can remove test members or change test passwords. Use the disposable launcher for normal development.

**MCP specs.** `mcp-web.spec.ts` and `pfi-r3-docs.spec.ts` talk to the MCP gateway. On the stack that `make e2e` starts (MCP and client registration are switched on there, `E2E_MCP_OAUTH=1`) they make their own token through the normal OAuth flow, `client/apps/e2e/support/mcpGrant.ts`: dynamic client registration, the consent page driven in the browser with the write scopes ticked, the PKCE exchange, and the token revoked at the end. The helper refuses a non-loopback origin and signs in once as a seeded owner account (it stops on HTTP 401 or 429 without a retry). Against any other stack the specs are skipped unless a hand-made token is given in `E2E_MCP_TOKEN`.

**A stack behind a private CA.** `E2E_STACK_PROFILE=tls E2E_BROWSERS=chromium,webkit apps/e2e/run.sh <spec>` starts the default stack behind a TLS front (the web image's Caddy, `docker/compose.e2e-tls.yaml`) with a certificate of a CA that `run.sh` makes for that run, at `https://penfii-e2e.test:8443`: a non-loopback `https` service address (`PENFII_PUBLIC_URL`), reached by the name Docker's DNS gives the front. The browser container joins the stack's network and is built from `apps/e2e/runner/Dockerfile`, which trusts the run's CA: Chromium through an NSS database in its `HOME`, WebKit and Node through the system store (`NODE_EXTRA_CA_CERTS`). No certificate error is ignored, so a pass checks the certificate. **Firefox is refused** (`run.sh` exits): the Firefox that Playwright ships ignores enterprise policies and autoconfig and does not read the system store or a seeded profile (tried: `policies.json`, `security.enterprise_roots.enabled`, `defaults/profile` with a certificate database, autoconfig), so there is no way to give it a private CA without turning certificate checks off. The older recipe for any other stack (a TLS proxy of your own, `E2E_BASE_URL`, `E2E_REMOTE_ORIGIN`, `E2E_MAILPIT`, `NODE_EXTRA_CA_CERTS=<ca.crt>`, and for Chromium the public-key pin `E2E_TLS_SPKI`) still works; `E2E_TLS_IGNORE_ERRORS=1` makes Firefox and WebKit ignore certificate errors entirely: use it only against a stack you control and treat those runs as checks of the browser flow, not of certificate validation.

**WebKit on a host runner.** `npx playwright install-deps webkit` installs Playwright's current required system packages; the set varies by distribution and Playwright version and includes GTK, GStreamer, Mesa/GBM, GLib/GIO networking and fonts. The Docker runner uses its pinned Playwright image and its own libraries. For a host run where those packages cannot be installed system-wide, unpack the matching packages into a private directory containing the shared libraries and set `PW_EXTRA_LIBS=<library-directory>`; `apps/e2e/run.sh` adds it to `LD_LIBRARY_PATH`. For TLS, unpack `glib-networking` too and set `GIO_EXTRA_MODULES=<directory-containing-gio-modules>` (usually the extracted `usr/lib/<triplet>/gio/modules`). These variables are forwarded only to the host browser runner. `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1` may be set on a host run only when system package validation cannot see dependencies supplied privately; it skips Playwright's preflight check but does not supply libraries or make an incompatible library load. Do not use it as a default. The invitation specs then check the shown link, mailed link and join; on a loopback stack they check that the dialog says no link can be made.

**A shared test deployment.** The same specs can run against a deployment that is not on this machine when it has test accounts of its own (the Workspace owners A and B named "E2E Alpha" and "E2E Bravo" through `E2E_EMAIL_A`, `E2E_EMAIL_B`, `E2E_NAME_A`, `E2E_NAME_B`, a MEMBER in `E2E_EMAIL_MEMBER`, and the security and multi-user accounts of the seed scripts). Provide `E2E_PASSWORD_A` and `E2E_PASSWORD_B` separately for owners with different passwords; the legacy `E2E_PASSWORD` remains a fallback for both and is enough for single-account runs. Optional `E2E_PASSWORD_MFA` and `E2E_PASSWORD_PASSWORD` override the dedicated security accounts; unset values use the legacy password. Passwords are read only from the process environment and are not written to artifacts. Set `E2E_BASE_URL=https://<host>` and repeat the origin in `E2E_REMOTE_ORIGIN=https://<host>`; without that the loopback rule applies. Never name a deployment that holds real work: the tests create Projects, channels and Docs that cannot be deleted through the API, and the security tests change passwords.

### Cleaning up test data (`scripts/qa-cleanup.mjs`)

**Names.** Every Project, channel, Doc, account and OAuth client a test makes is named `qa-*` (manual and agent testing) or `e2e-*` (the end-to-end suite), so it can be found and removed. Never use a person's account or a Workspace that holds real work.

**Method.** Test Projects and channels go to the trash through the product's own commands (archive, then trash; both are reversible, nothing is deleted for good). `scripts/qa-cleanup.mjs` does it through the public API, as an ordinary member account named `qa-cleanup-*` (never an owner or admin session). The account can only act on what it administers, so it needs to be made a Project admin or a channel manager of the leftovers, or to have created them.

1. **Find (read-only, the default).** `QA_CLEANUP_BASE_URL=... QA_CLEANUP_EMAIL=... QA_CLEANUP_PASSWORD=... QA_CLEANUP_WORKSPACE=... node scripts/qa-cleanup.mjs list`. It prints each candidate's kind, ID, state, creation time, name and flags. A candidate's name starts with `qa-` or `e2e-` (add a condition with `--match <regex>`; it only adds). Items the account cannot act on, items listed in `--exclude <id,id>`, and items with people who are not test accounts are flagged and left out (`--include-flagged` shows them). The password comes from the environment only and is never printed.
2. **Approve.** A person reads the list and writes down the IDs to remove. Nothing is moved before that. This is the approval step: do not pipe `list` into `trash`.
3. **Trash.** `node scripts/qa-cleanup.mjs trash --ids <id,id>` (or `--ids-file <path>`). For each ID it reads the name and state again right before the move and skips an item that was renamed, restored or already trashed, then moves it with `expectedState` and an idempotency key, so a re-run of the same list is safe and resumes where it stopped. It ends with processed, skipped (with the reason), failed and remaining. Exit codes: 0 done, 2 some failed, 3 stopped on HTTP 429, 1 a settings error.
4. **429 stops it.** A login or request answered 429 stops the run at once and reports what remains; nothing is retried. Wait for the lock to expire (about 15 minutes after the last failure) and run again once. Never delete throttle rows.

**Where it runs.** On a loopback address, or on a disposable stack named in `QA_CLEANUP_ALLOW_REMOTE` (the exact origin). Never against the shared QA or dev deployment or a Workspace with real data: there a person who owns the data trashes the leftovers in the app. Restore a wrong move from Settings > Workspace > Trash.

**What it does not remove.** OAuth client registrations made by tests are purged by the server's retention job (`oauth/retention.rs`); accounts are disabled with `admin-cli`, not deleted. When the work is finished, disable the test accounts and report the test data left behind. The end-to-end suite's own records (`e2e-*`) are removed with the disposable stack (`apps/e2e/run.sh --clean <project>`).

### Repository-level

- The Compose file is validated with `docker compose --env-file docker/.env.example -f docker/compose.yaml config --quiet`, and CI also builds the three images.
- `make -C server integration` runs the whole server suite. For local shard measurements, start two or four invocations with the same `INTEGRATION_SHARD_COUNT` and distinct one-based `INTEGRATION_SHARD_INDEX` values. Each invocation starts its own database and search service. Shard 1 also runs migrations, SQLx checking, and all tests outside the integration binary. Each shard checks its observed test names against its assignment. On GitHub, `server-test` requires both shard jobs and checks their combined lists for coverage.
- GitHub's `docker` job builds all Compose images with `docker/compose.ci.yaml`, refreshes base images and runtime package upgrades, and verifies the install ZIP. It exports the core-api, web and OpenSearch images once. The `supply-chain` job verifies the commit and loaded image IDs from that same run before making its SBOMs and the container scan (`python3 -I docker/scripts/test_scan_report.py` tests the scan tooling first). The image bundle expires after three days. Rerun the Docker build as well if the bundle has expired. The reports are kept for 90 days.
- Third-party notices are generated: `make notices` at the repository root (or in `server/` and in `client/`) regenerates both `THIRD-PARTY-NOTICES.md` files after `Cargo.lock` or `package-lock.json` changes. `make quick` in `server/` and `npm run licenses` (part of `npm run ci`) in `client/` fail when the file is out of date.

### Dependency updates

- **Pull requests.** Dependabot (`.github/dependabot.yml`) opens them weekly, one ecosystem a day: Cargo on Monday, npm on Tuesday, GitHub Actions on Wednesday, Docker base images on Thursday. Cargo and npm group their minor and patch updates; a major update is a pull request of its own, so a failure names its cause. A Dependabot pull request does not regenerate the notices, so its first CI run fails on the notices check until someone does: check out its branch, run `make notices` at the repository root, commit `server/THIRD-PARTY-NOTICES.md` and `client/THIRD-PARTY-NOTICES.md`, push. This stays manual on purpose: Dependabot's token is read-only, a push made with the workflow's own token starts no workflow, and a `pull_request_target` job that writes to a branch would run the pull request's code with write access.
- **Before merging** one: the whole `make ci` on its final commit (tests, `cargo deny` advisories and licences, `npm audit --omit=dev`, notices), then the application behaviour the update can reach (for `object_store`, an upload, a download and a delete against the S3 store; for the client toolchain, `make -C client check`). A security check is never skipped to take an update. An `ignore` of `server/deny.toml` carries its reason and what ends it; take it out in the update that ends it.
- **The Node line.** The web image's build stage (`docker/web/Dockerfile`), CI (`.github/workflows/ci.yml`), `scripts/ci/common.sh`, `client/Makefile` and the `@types/node` of the client are one decision: Node 22, at the same patch release. Dependabot takes the patch and minor releases of the image and of `@types/node` and ignores a new major line, so one of the places does not move alone (a type package of a newer Node would allow APIs that the CI Node does not have). Node 22 is in maintenance until 30 April 2027; move to a newer LTS before then by changing all of these together and running `make ci`, `make -C client check` and the web image build.

**Decisions for the open pull requests of v0.7.0 (#60 to #65, PFI-181).** Dependabot's pull requests were not merged as they stood; each change was made again on the release branch, behind the whole `make ci`, and the pull request is superseded by it.

| Pull request | Decision | Reason and what was checked |
|---|---|---|
| #61 Cargo, 9 crates · #62 `object_store` 0.13.2 → 0.14.3 | Taken together (PFI-182) | Both failed only on the stale notices check. `object_store` 0.14 moves to reqwest 0.13; the S3 client still reads the system's root certificates. Every other compatible crate in `Cargo.lock` moved with it, notices were regenerated. RUSTSEC-2026-0542 (`humantime`, *unmaintained*, the note on #62) was no vulnerability and no reason to hurry; the update removed the crate, and it ended the three `deny.toml` ignores for RUSTSEC-2026-0194, -0195 (`quick-xml`) and -0542. |
| #63 npm minor and patch group, 17 packages | Taken (PFI-183) | One test failed (`actionEditor`, "creates a ticket in a chosen initial state"): TanStack Query 5.105.2 and later deliver the board after the select first renders, and a value that is not an option yet is not selected. The test now waits for the board's States; the product code did not change. |
| #65 jsdom 28 → 31 | Taken (PFI-184) | Six Docs tests failed because jsdom 31.1 added its own `matchMedia`, which answers from a 1024 px window, so `(max-width: 1100px)` matched and the Docs panel became a sheet. The DOM tests now bring their own desktop `matchMedia`. No assertion changed and no product code: a change of the test environment, not a regression. |
| #60 Node image 22 → 26 · #64 `@types/node` 22 → 26 | Not taken; replaced by the patch release (PFI-185) | A passing CI is not an approval of a new Node line. Node 22 stays (maintenance until 30 April 2027) and moved to 22.24.0, the current security release, everywhere; `@types/node` to 22.20.8. Revisit before April 2027, all places together, as under *The Node line*. Dependabot no longer opens a major Node pull request (PFI-186). |

Each update went through `make ci`, which runs `cargo deny` (advisories and licences) and `npm audit --omit=dev`; no security or licence check was skipped or weakened to take one.

`scripts/upgrade/` is no part of a release or of CI. It is kept because it is the evidence behind the upgrade from before Markdown bodies ([self-hosting](self-hosting.md#rehearsing-it-yourself)), which someone on such a version can still rehearse.

## Load and long-running tests

`scripts/perf/` (Python 3 standard library only) puts load on a disposable stack of its own (Compose project `penfii-perf-*`, published on a loopback port only; the tools refuse any other address). It is not part of CI: run it before a minor release, on a machine with at least 8 CPUs, 8 GB of free memory and little else running.

```sh
make perf-soak PROFILE=L                               # build this checkout, seed, 15 min warm-up, 2 h load, 15 min idle, faults
python3 -I scripts/perf/soak.py --profile S --duration 10m   # a short run; rules that need a long one report SKIP
python3 -m unittest discover -s scripts/perf           # the verdict rules on made-up data, no containers
```

Every server container is pinned to the same four CPUs (`PERF_SERVER_CPUS`, `0-3`) with memory limits of 1 GB (core-api), 2 GB (PostgreSQL, OpenSearch) and 512 MB (MinIO); the load generator runs on others (`PERF_LOAD_CPUS`, `4-7`). To measure released images instead of the checkout, set `PERF_IMAGE_PREFIX=ghcr.io/penfii PERF_IMAGE_TAG=0.7.2`. The sizes S, M and L are in `seed.py`; L is an internal test size, not a supported limit.

The run directory `scripts/perf/runs/<profile>-<time>/` (git-ignored; it holds throwaway credentials) keeps the core-api log, the CSV files and `verdict.md`: PASS, FAIL or SKIP per rule (errors, latency budget and trend, memory and descriptor growth, database connections, delivery backlog, recovery after a restart or outage of each dependency) and reports of storage growth and notification arrival. The stack is removed afterwards unless `--keep` is given; `scripts/perf/stack.sh down <run directory>` removes a kept one. The single scenarios also run on a seeded stack: `load.py --scenario mixed|burst|abuse|faults --run <run directory>` (`burst`: 20 people saving in one Project without a pause; `abuse`: one person's heavy reads and writes while another's latency is measured). To compare limits of requests per person (PFI-230), export `PENFII_HTTP_USER_CONCURRENCY` before `stack.sh up`, or before `stack.sh dc <run directory> up -d --wait core-api web` on a kept stack.

### Performance gate

`scripts/perf/gate.py` is the one definition of the write performance a release has to keep; tickets point here. It compares a candidate build with the **published v0.7.2 images on data made with v0.7.2** (the release's install ZIP and images are downloaded; nothing outside the checkout is needed) and passes only when **every case has a median of at least 0.90 of v0.7.2 and there is no error**.

```sh
python3 -I scripts/perf/gate.py --candidate commit:HEAD                                  # build a commit
python3 -I scripts/perf/gate.py --candidate images:CORE_API,WEB,OPENSEARCH               # images built locally
python3 -I scripts/perf/gate.py --candidate release:0.8.0                                # a published release
python3 -I scripts/perf/gate.py --candidate commit:HEAD --trial                          # does the tool run? never a result
```

- **Cases:** one person writing without a pause; 20 accounts writing in 20 Projects; 20 accounts writing in one Project. A write is a title change of the writer's own Ticket. Each person keeps the default limit of 8 requests at a time.
- **Machine:** nothing else running. It refuses to start while another test container runs or load1 is 2.5 or more. It needs 8 CPUs or more, 8 GB of free memory and 30 GB of disk. Every server container of every build is pinned to the same CPUs (the first L3 group, `--server-cpus`) and the load generator to others (`--load-cpus`); the background worker is on. A Compose project that has to stay up can be named with `--idle-project NAME` (repeatable): its containers do not block, but their total CPU is sampled at the start of each bundle and after each run, and more than 0.25 CPU refuses the start or makes the run an error; names and values are in the result. CPU model and sets, governor, clocks, temperature, load, database settings and image ids are in the result.
- **Runs:** 6 runs of 30 s (after 5 s of warm-up) for each build and case, the builds taking turns. Every run starts from a fresh copy of the same data (`seed.py`, profile L), after a `CHECKPOINT`, with nothing left to deliver.
- **Invalid:** the best run of a build and case is more than 1.3 times its worst, a run is missing, v0.7.2 answered an error, or another test container appeared.
- **Rerun and stop:** a bundle that fails or is invalid is measured once more with the order reversed, and the second result counts. No more than 3 bundles of one candidate (the same image) and none a day after the first. A result that is not PASS is not a pass; accepting a shortfall is the owner's decision.
- **Reuse:** an earlier result holds only while the server and database code and the measurement conditions are the same.

It takes about an hour and a half and writes `result.json` and `summary.md` (every run, medians, ratios) under `scripts/perf/runs/gate-<time>/`; `bundles.json` in `runs/gate-cache/` counts the bundles. It uses the Compose project `penfii-perf-gate` and the subnets `172.29.232.0/24` and `172.29.233.0/26`, and removes its containers and data volumes at the end.

**An experiment** (finding a cause, not judging a release) uses the same tool: several named candidates in one session, a subset of the cases, a variable of one candidate, and the database wait events sampled every 100 ms (event names only, no statements or parameters). Every candidate is compared with v0.7.2.

```sh
python3 -I scripts/perf/gate.py --cases same,many --sample-waits \
  --candidate B=commit:1e330cd0 --candidate C=commit:22f97e76 --candidate C-noworker=commit:22f97e76 \
  --set C-noworker:PENFII_WORKER=false
```

### Observing real use

`scripts/perf/observe.py` measures a running deployment from another machine and changes nothing on it: it reads `docker ps/logs/inspect/stats`, `/readyz` inside the web container, `df` of the two data disks and counts in a read-only transaction. It keeps time, method, route template, status, latency and counts, never log lines, ids, addresses or user agents. Collecting on a real deployment needs its operator's approval.

```sh
DOCKER_HOST=ssh://<operator>@<host> python3 -I scripts/perf/observe.py collect --out <folder outside the checkout>
python3 -I scripts/perf/observe.py report --out <folder> [--against <folder of the release before>]
```

1. Collect by hand, into one folder per release: **right before an upgrade** (a re-created container starts with an empty log, so what was not read is gone), about an hour and about a day after it, and whenever a problem is looked into. No schedule is needed. Every run adds to the folder. `log_gap=True` means the log turned over since the run before (the services keep 3 files of 10 MB): the lost part is not in the numbers.
2. No minimum length. The report says the time and the number of answers it stands on, and the judgement goes no further than those. `--against` compares two releases on the routes both have enough answers for.
3. A route is judged from 200 successful answers (p50 from 20, p99 from 1,000); below that the report says `unverified`. No 5xx in n requests only means a rate below 3/n.
4. Investigate: any 5xx; p95 over 500 ms (board, search), 200 ms (other reads) or 300 ms (writes); p99 over 2 s; a restart, an OOM kill, `/readyz` not ok, dead receipts, a delivery waiting over 60 s in two runs in a row, a transaction idle over 60 s, a data disk 80 % full. Each item gets a ticket or a written reason.
5. Put the report into the record of the upgrade. Keep the folder until the next release has been compared with it, then delete it.

## Where things are

**Server** (`server/`):

| Path | What is there |
|---|---|
| `apps/core-api` | Start and stop of the server: `main.rs` reads the settings, opens the services, starts the workers, serves. |
| `apps/admin-cli` | Operator commands, one module per group (`accounts`, `database`, `erasure`, `events`, `search`, ...). |
| `crates/core` | The domain and all SQL, one module per area. A large area is a folder with one file per task (`docs/`, `work/`, `space_purge/`). |
| `crates/http-api` | Routes (`routes/`), extractors, error mapping, WebSockets. |
| `crates/mcp` | `catalog.rs` and `domains/` declare and run the tools, `tools.rs` holds what they share, `coverage/*.tsv` says which tool stands for which route. |
| `crates/contracts` | Request and response types. |
| `tests/` | Integration tests and the API contract test. |

**Client** (`client/packages/`):

| Path | What is there |
|---|---|
| `api-client` | `transport.ts` (requests, errors, session), `resources/` (one file of calls per area), `types.ts`, `normalize.ts`. |
| `client/src/data` | What every feature shares: the query client, the query keys, query options, freshness after socket notices, the echo of one's own writes. |
| `client/src/modules/<area>` | The screens of one area, its write hooks and, where it has them, its `queries.ts`. |
| `client/src/ui`, `design`, `markdown` | Building blocks below `data/`. |
| `client/src/shell`, `pages`, `mobile` | Layout and routes, above the features. |

**Rules for something new.** The test named is the one that fails when the rule is missed.

| New | Do | Test |
|---|---|---|
| Route | Describe it in `server/api/openapi.json`, then `npm run contract:sync` and `contract:types`. | `server/tests/contract.rs`, the `contract` CI job |
| Route | Say in `server/crates/mcp/coverage/<area>.tsv` whether a tool stands for it, or why none does. | `every_http_route_is_classified_exactly_once` |
| Tool | Declare it in a module of `crates/mcp/src/domains`, give it a toolset, regenerate the table in `docs/mcp-tools.md`. | `the_documented_tools_are_the_catalog`, `the_lists_stay_within_their_sizes` |
| Setting | Read it with the readers of `core/src/config.rs` and ask that reader in `Settings::read`; document it in [Configuration](configuration.md) and the Compose files. | `the_start_checks_each_name_as_its_kind` (add the name there) |
| Query | Key in `data/queryKeys.ts`, options in `data/queries.ts` or the module's `queries.ts`, with the request's signal; say which writes make it stale. | `queryKeys.test.ts` |
| Read made of several statements in `core` | Take a `db::read_snapshot` and read everything on it, the rights included. | `every_composed_read_sees_one_state_or_says_why_not` |
| Advisory lock | Add it to `core/src/locks.rs` with its place in the order written there. Builds for the integration tests refuse a lock taken against that order. | `advisory_locks_are_taken_in_one_place`, `a_lock_taken_against_the_order_fails` |
| Code that changes who may see something | Say what it tells open sockets. | `every_writer_of_access_says_what_it_tells` |
| Table that hangs below a Project | Decide what permanent deletion does with it (`core/src/space_purge`). | `every_table_below_a_project_is_handled` |
| Import between client layers | A lower layer does not import a higher one. | `npm run lint` |

## Changing the schema

The schema is `database/migrations/*.sql`, compiled into the server by `sqlx::migrate!` (`server/crates/core/src/migrate.rs`) and applied once each, in order, by `admin-cli migrate` (the migration credential). core-api does not migrate; it refuses to start when the recorded history is behind this build.

- Add the next numbered file (`database/migrations/0005_<what>.sql`). Never edit a file that was already applied or released: its checksum is recorded and the server refuses to start on a changed file. One file, one change.
- A release ships the changes made since the previous one as one file (`0002_after_v0_1_0.sql`, `0003_after_v0_3_1.sql`, `0004_after_v0_4_1.sql`), so a new installation and an upgraded one run the same SQL. When the files of a development cycle are merged into one before the release, a database that already applied them has a history the new build does not know: recreate it, or teach `admin-cli migrate` to rewrite that exact history, as `consolidate_split` in `server/crates/core/src/migrate.rs` does for the split 0003-0007 of the v0.3.1 cycle, the split 0004-0005 of the v0.4.1 cycle and the split 0009-0010 of the v0.6.0 cycle (one `Split` entry each; it recognises the files by their checksums, checks the objects they made, and refuses anything partial).
- Each file runs in a transaction, so it needs no `IF NOT EXISTS` guards and may use `DO $$` blocks and functions. Qualify every name with the `penfii.` schema. A change that needs existing rows converted does it in the same file. Before writing a migration that updates or deletes rows, count how many rows it will touch. A change that would lock a large table for a long time is written in batches, or, for an index, outside a transaction.
- `CREATE INDEX CONCURRENTLY` cannot run inside a transaction. Put `-- no-transaction` on the first line of that file. It is safe only when one instance migrates: the build waits for every transaction that is open, and a second instance waiting for the migration lock holds one, so instances that start together deadlock (`40P01`; `migrations::instances_that_start_together_apply_each_migration_once` fails). Do not add such a file unless the release notes tell operators to run `admin-cli migrate` once, alone, before starting the servers. Otherwise avoid the index (for example, read the rows to change once and change them by primary key in batches, as `webhooks::sweep_receipts` does), or, for a small table, use a plain `CREATE INDEX` in an ordinary file. The runner does support it (sqlx 0.8): the same statement is refused in an ordinary file and applied in a no-transaction file. sqlx sends the file as one script, and PostgreSQL runs a multi-statement script as one transaction, so a script that fails does not keep its earlier statements. What does stay is a crash after the script has committed and before its history row is written, and an `INVALID` index left by a failed `CREATE INDEX CONCURRENTLY`. Write the file so a second run is safe (`IF NOT EXISTS`, and drop an invalid index before creating it again). There is no down migration: rolling back a release is restoring a backup ([Self-hosting](self-hosting.md#database-checks-and-restoring-by-hand)).
- A foreign key or an index that is added later is decided from a measurement on real data, and the reason is written in the migration's comment.
- `server/tests/integration/migrations.rs` asserts the list of recorded versions; update it when you add a file. The test suite applies the whole history to an empty database, so a broken file fails the suite. It also checks that a no-transaction file keeps a partial apply and can be run again.
- Read columns with `row.try_get("column")?`, never `row.get(..)`: `get` panics when a column is missing or of another type, and `server/clippy.toml` makes clippy refuse it in the server's code (integration tests may use it). A handler that panics anyway is answered `500 internal` (CORS headers included) and the process goes on; see [Operations](operations.md#background-workers) for the workers.
- Some queries are checked at compile time (`query!`, `query_as!`, `query_scalar!` in `identity/throttle.rs`, `identity/reset.rs`, `identity/session.rs` and `events.rs`). The checked data is `server/.sqlx`. After changing one of those queries, or a column it reads, refresh it from a migrated database and commit the result:

```sh
export DATABASE_URL=postgres://penfii:penfii@127.0.0.1:5432/penfii   # already migrated
cargo sqlx prepare --workspace -- --locked
```

`cargo sqlx prepare --check` fails when `.sqlx` is stale. `make integration` runs that check. Builds that set `DATABASE_URL` to a database without the schema (the test runner's empty `penfii` database, the Docker build) set `SQLX_OFFLINE=true` so they use `.sqlx` instead of asking the database. A query assembled with `format!` cannot use these macros; leave it as `sqlx::query`.
- `0001_initial.sql` is the whole schema of v0.1.0 as one file, byte for byte as released (a v0.1.0 database has its checksum recorded). `0002_after_v0_1_0.sql` is every change made before v0.2.0, so a v0.1.0 database upgrades in place. Later changes are new files next to them. `migrations.rs` checks that a database with the v0.1.0 history and data upgrades and keeps its rows.

## Changing the API

To use the API from another program, start with [Using the API](api.md). `server/api/openapi.json` is maintained by hand and is the reference for the client. A test (`server/tests/contract.rs`) fails when a route and the file disagree, or when a type in `server/crates/contracts` and the schema of the same name disagree on properties, nullability or value kinds. The integration tests also hold every JSON answer of success they get against the schema of its operation (`server/tests/integration/common/contract.rs`), so an answer the file does not describe fails the test that got it; the whole suite must check at least as many operations as `server/tests/integration/contract-operations.floor` says (raise it when the number rises). Write a value that can be `null` as `"type": ["string", "null"]` (for a `$ref`: `anyOf` with `{"type": "null"}`); `nullable` is not an OpenAPI 3.1 keyword.

The client keeps a copy at `client/packages/contracts/openapi.json` and its types in `client/packages/contracts/src/index.ts`. After changing the server's file, run `npm run contract:sync` in `client/` (it copies `server/api/openapi.json`, or the file or URL in `$PENFII_OPENAPI`) and then `npm run contract:types` (it rewrites `client/packages/contracts/src/generated.ts`, the TypeScript types of that copy, and fails on a key written twice in one object), then let `npm run typecheck` and `npm test` show where the types disagree. A model whose schema is complete is an alias of its generated type in `index.ts`, so a server change to it is a type error; the others are still written by hand until their schemas say what the server sends (every required field, closed sets of values as `enum`). `make check` fails when `generated.ts` is not what the copy produces. A field that only the client has belongs in the exception tables at the top of `client/packages/contracts/src/openapi.test.ts`, with the reason. CI fails when the copy differs from the server's file.

### Schemathesis (by hand, not in CI)

A one-off search for server errors and answers that do not match `server/api/openapi.json`. It writes data, so it runs only against a throwaway server and database. It is not a CI check: most of what it reports on this API is undeclared status codes and content types.

1. Build and start core-api on an empty database (`admin-cli migrate`, then `admin-cli bootstrap`, and `admin-cli create-user` for a second member of that Workspace), with OpenSearch (search answers 503 without it) and object storage. For the OAuth and Push operations also set `PENFII_MCP_ENABLED=1`, `PENFII_MCP_DCR_ENABLED=1` and a key pair from `admin-cli vapid-keys`.
2. Seed it and pin the path ids, from the repository root:

```sh
SEED_EMAIL=... SEED_PASSWORD=... SEED_EMAIL_2=... SEED_PASSWORD_2=... SEED_VAPID_PUBLIC=... \
  python3 -B tools/schemathesis/seed.py --base http://127.0.0.1:8080 --out /tmp/schemathesis
```

   It makes one object of each kind it can and writes `openapi.json` with those ids as the only values, and `cookie`, to `--out`. It prints what it could not make and every id that stays unpinned: an operation with such an id is only checked for its refusal. It adds nothing by itself for a new kind of object: add it to `seed()`.
3. Run in `--out`, with `COOKIE` set to the content of `cookie`, three times, each on a freshly set up and seeded server (steps 1 and 2): one pass that removes a seeded object early turns every later operation on it into a 404.

```sh
st() {
  docker run --rm --network host -v "$PWD":/w -w /w schemathesis/schemathesis:stable run /w/openapi.json \
    --url http://127.0.0.1:8080 -H "Cookie: $COOKIE" -H "X-Penfii-Client: 1" -H "Origin: http://127.0.0.1:8080" \
    --checks not_a_server_error,response_schema_conformance --max-examples 20 --continue-on-failure --seed 1 "$@"
}
session='^/v1/(session|auth|events|me/(sessions|mfa|password|apps|email-change|external))|^/(oauth|mcp|hooks)'
removes='/(purge|trash|archive)(/|$)|/commands/\{command\}|/commands/[^/]*(trash|archive|delete|cancel|abort|remove)'
st --exclude-path-regex "$session|$removes" --exclude-method DELETE   # everything that keeps the objects
st --include-path-regex "$removes"                                    # the next server
st --include-method DELETE --exclude-path-regex "$session"            # and the next
```

A new OpenSearch index prefix is needed with each new database.

The excluded paths would end the session the run signs in with. Without `PENFII_MCP_ENABLED` the MCP and OAuth routes answer an empty 404, and without a VAPID key a Push subscription is 503 `push_not_configured`: both are expected. Some operations still only answer 404: those that need a secret (a transfer address, an invitation link), an external sign-in provider, an organization, a state the seed does not set up, or an id inside the request body. Each other 5xx or mismatch is a defect. The v0.8.0 run (Schemathesis 4.36.5, 357 operations, 20,851 cases) found one, since corrected: a NUL character inside a value stored as JSON was 500 instead of 400. Its seeded objects were only some kinds: of the 323 operations with an id in the path, 246 had every such id pinned, and 122 operations only ever answered 404. For those 122 the run checked no more than that refusal, not what they do with an object that exists or how their successful answers look. With the seed script and the three passes (v0.9.0 development, 2026-12-29: 359 operations, 21,133 cases, no server error) 24 operations only answered 404: transfers (2), invitations by token (2), an external provider (2), an organization (1), a state the seed does not leave behind (7: purge previews, a join guide, an avatar, a reminder, an archive schedule, a removed OAuth grant), commands whose name is in the path (2), and ids in the body or the query, which pinning does not reach (8).

## Releases

What follows is what the repository itself shows about how Penfii is released. It says nothing about who may merge or tag, and a change that only edits documentation never tags, pushes or deploys anything.

**Versions and tags.** Releases are numbered `MAJOR.MINOR.PATCH` and are all `0.x` for now: the API, the schema and the settings can change between them ([Known limitations](known-limitations.md#stability)). A release is an annotated Git tag `vX.Y.Z` (`v0.1.0` to `v0.3.1` so far) on a commit of `main`; from `v0.2.0` on that commit is named `Release vX.Y.Z`. The public repository on GitHub is a mirror that carries `main` and those tags (the working branch `dev` is not mirrored). The release notes are the [changelog](../CHANGELOG.md). People install from a tag ([Self-hosting](self-hosting.md#install)).

**Before a squash merge into `main`,** `git log dev..origin/main` must be empty: a commit made on `main` alone is undone without a word when `main` takes the content of `dev`. Merge `main` into `dev` first.

**Base images.** OpenSearch's base is pinned by digest in `docker/opensearch/Dockerfile`; change the tag and the digest together. The other bases are named by tag, so that a rebuild takes their security updates; a release resolves each to a digest once and records it (`NAME.inputs.txt`).

**What a release commit changes.** Look at any `Release vX.Y.Z` commit (`git show --stat v0.3.0`):

- `CHANGELOG.md` gets a `## X.Y.Z` section: an *Upgrading from …* part first (anything an operator has to do, such as a migration or a setting; "none" is said when none), then *Added*, *Changed*, *Fixed*, *Security* or *Development* as they apply.
- The version is set in the manifest of every crate under `server/apps/` and `server/crates/` and in `Cargo.lock`, and in every `package.json` under `client/` and `package-lock.json`.
- The sentence that names the current release is updated in `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `docs/README.md`, `docs/known-limitations.md` and `docs/self-hosting.md`, which also gets a *From … to …* section under [Updating](self-hosting.md#updating) and the new tag in its commands.

**API compatibility report.** Before the tag, compare the API description of the previous release with the candidate's and read every line: each breaking change is either intended and written in the changelog, or a defect. It is a report for a person, not a CI gate (a corrected description also shows up here).

```sh
git show vPREVIOUS:server/api/openapi.json > /tmp/openapi-previous.json
docker run --rm --network none -v /tmp/openapi-previous.json:/previous.json:ro -v "$PWD/server/api/openapi.json":/candidate.json:ro \
  tufin/oasdiff@sha256:d3c202f2b65da0019a5132d4398f91ad393bd9c6aabf701601c1adc886150cdb breaking /previous.json /candidate.json
```

**Publishing a release (images, install ZIP).** The tag is made and pushed first, as above; publishing never changes it. `.github/workflows/release.yml` is started by hand with the tag (`publish: false` is a dry run) and takes the images, source settings, storage setup and database restore check from the tag's checkout. The ZIP's install template, backup and rehearsal scripts come from the tooling checkout. It refuses a tag that is not annotated, not on `main`, whose manifests or changelog do not say that version, or whose commit has no successful CI run. It then builds `ghcr.io/penfii/core-api`, `web` and `opensearch` (`linux/amd64`, labels with version and commit, provenance and SBOM attestation) and pushes only the version tag, never `latest`: a tag that already exists in GHCR is kept, and the run fails if it was built from another commit. Each build pulls its bases again, pins each `FROM` image to the digest it resolved (recorded with the security-refresh value in `NAME.inputs.txt`, kept as a run artifact) and re-runs the package-upgrade layer with a new `PENFII_SECURITY_REFRESH`, as CI does. After that it pulls the images anonymously, checks the labels, makes the SBOMs, scans every image and judges the findings (below), installs from the ZIP with the published images and runs the smoke test (`docker/release/smoke.sh`: first account, sign-in, project, Ticket, file upload, restart, data checks and an isolated backup and restore rehearsal), and creates a **draft** GitHub Release with the ZIP, `SHA256SUMS`, the SBOMs, the scan reports and notes drafted from the changelog. A person publishes the draft. A new GHCR package is private: make it public once in the package settings. The smoke stack and its rehearsal pin all five of their networks to small ranges in `172.29.0.0/16` (`SMOKE_SUBNET`, `SMOKE_DATA_SUBNET`, `SMOKE_REHEARSAL_SUBNET`, `SMOKE_REHEARSAL_DATA_SUBNET`, `SMOKE_REHEARSAL_EDGE_SUBNET`; see the header of `smoke.sh`), apart from the install's default and from the E2E launcher's pools, so they use one /16 of Docker's address pools instead of five; the install's `compose.yaml` is unchanged (`smoke.sh env` writes the data range to a second Compose file next to it). If the rehearsal finds that a source container was restarted or recreated while it ran, the job log names the container and shows its restart count, exit code, OOM flag, health probes, last log lines and the daemon's container events of that window (`docker/release/smoke-diagnose.sh`), because the job removes its containers when it ends. The pieces are in `docker/release/` (`build-images.sh`, `package.sh`, `check-install-compose.py`, `smoke.sh`, `smoke-diagnose.sh`, `test-rehearsal.sh`, `release-notes.py`) and the ZIP's own files in `docker/install/`; `docker/install/compose.yaml` must stay equal to `docker/compose.yaml` except for the images (CI checks it), so a change to one is made in the other. The release workflow and the normal Docker CI job both run the fast shell regressions in `docker/release/test-rehearsal.sh`.

**Findings that remain in the images (PFI-354).** The blocking ones are accepted until 2027-02-28 (`docker/scan-policy.toml`), on the condition that their impact and mitigation were checked, as below. v0.8.0 and the next release's images, scanned with Grype 0.124.0; the vulnerability database was built 2026-12-28T06:27:11Z for v0.8.0 and 2026-12-29T06:20:37Z for the candidate. v0.8.0 is its published `ghcr.io/penfii` images; the candidate's core-api, web and OpenSearch were **built locally at commit `9338b461`, not published**. Unique findings per image; a release scans its own images again.

| image | v0.8.0: Critical / High (with a fix) | candidate: Critical / High (with a fix) | candidate image |
|---|---|---|---|
| core-api | 2 / 58 (0) | 2 / 58 (0) | local `sha256:5bbceb41becd…` |
| web | 0 / 15 (0) | 0 / 15 (0) | local `sha256:0375df4acee1…` |
| OpenSearch | 0 / 0 | 0 / 0 | local `sha256:ae132a0c9183…` |
| postgres `17.12-trixie` | 9 / 114 (0) | 9 / 114 (0) | the same image for both, `sha256:4b444e65387d…` |
| silo | 0 / 3 (3), `RELEASE.2026-12-16` | 0 / 3 (3), `RELEASE.2026-12-26` | `pgsty/silo@sha256:4689ceceda2a…` |

- **What the blocking findings mean for Penfii.** Checked in the images and the code, not by an attack; the last column says what stays uncertain.

| finding | where | what an attacker needs | in Penfii | what remains |
|---|---|---|---|---|
| glibc CVE-2026-146838, High, **fixed by Red Hat** in 2.34-290.el9_9.3 | object store: `glibc`, `glibc-common`, `glibc-minimal-langpack` 2.34-290.el9_9.2 (`RELEASE.2026-12-26`, the newest tag) | a program that converts text to the character set CP1255, which only the locale `yi_US` uses | `silo` and `mc` are static binaries that do not load this glibc, and the image has no CP1255 converter; only the shell and `curl` of the health check and of `minio-setup` use it, without a locale | the image keeps an old package until upstream rebuilds: [pgsty/silo#465](https://github.com/pgsty/silo/issues/465) |
| Perl CVE-2026-151128, CVE-2026-151129, Critical, no fix in Debian 13 | core-api: `perl-base`; postgres: `perl`, `perl-base`, `libperl5.40`, `perl-modules-5.40` | to choose the module name that a running Perl program hands to `Module::Load` | the core-api image does not hold `Module::Load`, and core-api starts no other program. The PostgreSQL server has no PL/Perl in this image. The health check and commands such as `psql` and `pg_dump` do start Perl there: Debian's `pg_wrapper`, which does not load `Module::Load` (looked at in the running image) and gets its arguments from the Compose file and the operator's scripts | somebody who can already run commands in the container could use it, and gains nothing by it |
| libxml2 CVE-2026-6653, Critical, Debian 13: *no-dsa, minor* | postgres: `libxml2` 2.9.14 | to have the server parse XML with a document type definition of their own | Penfii stores and queries no XML. The restore check (`restore-check.sh`) uses XML functions on row counts it makes itself | somebody who can already send SQL of their own could crash a database process |

  All of these containers drop every capability and forbid new privileges. PostgreSQL and the object store have no published port and sit on the internal `data` network, which only core-api and the one-off tools share. **Tracking:** at every release and with the weekly rescan; take the first silo release with glibc 2.34-290.el9_9.3 or later and the first Debian packages with a fix, and remove the exception that covered them.
- **High without a fix:** the rest, among them 15 in curl in the web image.
- A shell-less base for core-api (`gcr.io/distroless/cc-debian13`: 0 Critical, 11 High in the same database) would remove the Perl rows, but the health check runs `bash` and `db-setup` runs `sh`; both would have to move into the binaries first. Not done.

The web image builds Caddy with newer Go modules than the Caddy release bundles (`docker/web/Dockerfile`); drop the `go get` pins once a Caddy release carries them.

**Release signing and build provenance (PFI-174).** BuildKit still records the build's provenance and its SBOM beside each image. The GitHub release workflow signs a separate release statement through GitHub Artifact Attestations. It binds the tag and its source commit to the three exact registry digests, the ZIP and the four CycloneDX SBOMs. A custom release predicate identifies the checked source tag independently of the tooling revision that ran the workflow. This also lets the workflow sign products checked on a rerun that reused a previously pushed image. Only the official repository's main workflow can publish. It signs after scanning and smoke checks, and verifies every subject before making the draft. The release includes the bundle for the optional [operator verification](self-hosting.md#verify-the-release-signature). The external images' digests are recorded in the scan manifest.

The web build verifies Go's module checksums and records the compiled Caddy binary's linked module versions and checksums, plus the digest of its generated manifests, in the image. The release job extracts that report by image digest into the web build's inputs record.

**Container scan.** `docker/scripts/supply-chain.sh scan` scans every image `docker/install/compose.yaml` runs: core-api, web and OpenSearch, and the external PostgreSQL and object store images (pulled for `linux/amd64`), all with one Grype database fetched once. `docker/scripts/scan-report.py verify` writes `scan-manifest.json` (per image: id, registry digest, platform, Grype version, database build time, status) and fails the scan when an image is missing or doubled, the database is missing, the scanner fails, a report is missing or broken, or a report is of another image, platform or digest. In a release that failure stops the run before the draft; nothing then says the images were scanned. A release scans the images of the install Compose file its ZIP ships (the tooling checkout's, `INSTALL_COMPOSE`), not the tag's copy, so the scan and the rescans name what users of the release run. The raw Grype JSON of every image, `scan-manifest.json` and the policy judgement are release assets (`sbom-*`). A difference between two reports means something only with the same image or the same database: `scan-report.py diff OLD NEW` says which changed, and two sets of images are compared with one database by giving both scans the same `GRYPE_DB_VOLUME`.

**Vulnerability policy and exceptions.** `docker/scan-policy.toml` judges the findings of a complete scan (`scan-report.py policy`; `policy.json`/`policy.txt` next to the untouched reports): a Critical blocks; a High with a fixed version blocks, because its impact has not been assessed; a High without one is listed for review, since no fix is not an acceptance; the rest is reported. `enforce = false` for now: the judgement is in the release notes and assets and fails nothing. Turning enforcement on, changing the severities, and every exception are maintainer decisions made in a reviewed change to that file. An exception names the vulnerability, the images (and optionally the package), the reason (for example: the affected code is not reachable in Penfii's configuration, with how that was checked), who approved it, when, and when it expires; it is reviewed again by then. An exception without approval or past its expiry is reported and not applied, and one that matches nothing any more is reported so it can be removed. `server/deny.toml` keeps the same kind of record for the Rust advisories.

**Rescanning a release.** `.github/workflows/rescan.yml` scans the latest published release every Monday, or a given tag by hand (Actions > Rescan release), with that day's database: each image by the digest recorded in the release's `sbom-scan-manifest.json`. Releases before that asset (up to v0.5.3) recorded only their three Penfii image digests; their PostgreSQL and object store images were not recorded and are scanned by the tag their Compose file names, which may be another image today (`pinned: false` in the manifest). It applies the policy and lists new, resolved and changed findings against the previous rescan of that release (kept 90 days as the `rescan-<tag>` artifact) or, the first time, against the reports attached to the release. It changes nothing and notifies no one: read the run summary. A new finding that the policy blocks is a reason for a patch release or an exception, decided by a maintainer.

**Checks.** A release commit is held to the same checks as any change: `make check` in [Server](#server-server) and [Client](#client-client), and the CI workflow below. A migration that is part of a release is never edited afterwards ([Changing the schema](#changing-the-schema)). There is no down migration, so going back to an older release means restoring a backup ([Backup](self-hosting.md#backup) and [Restore](self-hosting.md#database-checks-and-restoring-by-hand)); those procedures are kept there, not repeated here.

**CI.** `.github/workflows/ci.yml` runs on every pull request and on pushes to `dev` and `main`. Each job runs one script from `scripts/ci/`, the scripts `make ci` runs locally (see Checks). Its jobs are `server-quick` (rustfmt, clippy, licences, unused dependencies, notices), `server-deny` (RustSec advisories and licences), `server-test-shard` (the whole server suite in two shards on PostgreSQL 17 and OpenSearch with `nori`, containing the API contract test), `server-test` (both shards passed and together ran everything), `client-check` (licences, typecheck, lint, knip, tests, build), `client-audit` (`npm audit` of what ships to the browser), `contract` (the client's `openapi.json` equals the server's), `docker` (the Compose file is valid and the three images build), `gitleaks` and `supply-chain` (a CycloneDX SBOM of the source and of the core-api, web and OpenSearch images, stamped with the commit and the image id and validated, plus the container scan of every image of the install Compose file and the policy report, see [Releases](#releases); the scan step is report-only here, so neither findings nor a failed scan block a pull request, but a failed scan shows as a failed step; everything is kept as a build artifact; run it locally with `docker/scripts/supply-chain.sh sbom|scan OUTDIR` after `docker compose build`, then `docker/scripts/scan-report.py policy OUTDIR docker/scan-policy.toml`. It describes the images built from this checkout, not images another pipeline builds for a deployment; the SBOM carries the commit, and the tag only when the script runs on a checkout that has one, because CI does not run on tag pushes). Dependabot proposes cargo, npm, GitHub Actions and Docker base image updates weekly (`.github/dependabot.yml`). The maintainers' original repository is on their own Forgejo server and GitHub carries a mirror of `main` and the release tags, so GitHub Actions is the CI that runs: on a push of `main` it runs once for that commit, and a pushed tag starts nothing. Deploying a build to the maintainers' development environment is a separate, manual procedure in a private repository, not part of CI. Whether a given mirror push has started the workflow is visible on the repository's Actions page; it is not something a contributor has to set up.

## Database use

- A transaction holds a pool connection until it commits or rolls back. Inside it, do only database work. Password hashing, HTTP, SMTP, S3 and any other wait happen before the transaction opens or after it commits. Do not take a second connection from the pool while one transaction is open.
- Use the sqlx transaction API. Do not send `BEGIN`, `COMMIT` or `ROLLBACK` as SQL text.
- A time that is stored, or that decides whether a database row is expired, locked or inside a window, comes from PostgreSQL `now()`. A time on an event, a signature or an external call can come from the process clock.
- On shutdown, core-api stops accepting HTTP requests and finishes the ones in flight, stops background workers, lets the pushes and mail on their way finish, then closes the pool. Each step has a time limit.
- File objects are deleted after the commit that retires the file, by the `storage` event consumer. The request does not wait for the object store. Buckets are assumed not to use S3 Versioning; a versioned bucket can keep older versions, and this cleanup does not remove them.

## Conventions

- **Permissions are decided in the server**, from PostgreSQL, on every request. Do not add a cache, or a client-side check that replaces one.
- **Text is translated.** Every user-visible string in the client is a key in a catalog, with both a Korean and an English value. A language is its own file so that the one not in use is not downloaded: Korean in `i18n/messages.ko.ts` and each module's `messages.ts` (or `*Messages.ts`), English in the `.en.ts` file next to it. A new module catalog is spread into both `i18n/messages.ko.ts` and `i18n/messages.en.ts`.
- **A dialog is a `Dialog` or `Sheet`** from `client/packages/client/src/design/ui` (native `<dialog>` with `showModal`), not a hand-made overlay: that gives focus handling, Escape and an inert page behind it. A dialog opened from a menu item returns focus to something that still exists when it closes.
- **The client has layers.** In `client/packages/client/src`: `ui/`, `design/` and `markdown/` are below `data/` (query client, keys, query options, own-write echo, freshness), `data/` is below `modules/`, and `shell/`, `pages/` and `mobile/` are above them. A lower layer does not import a higher one; `npm run lint` checks it.
- **Writes go through a domain hook, not a call written into the screen.** New and changed code follows this; the older direct `api.*` calls move over when their screen is changed for another reason (there is no bulk rewrite).
  - *Where:* next to the domain, in its module (`modules/work/useTicketEditor.ts`, `modules/admin/useAdminAction.ts`), named `use…`.
  - *What it exposes:* `busy` (a second submit while one is running does nothing) and a readable `error` string, never the raw error. A hook that ends with the screen gone must not set state afterwards.
  - *Error text:* mapped once in the hook from the error code, through `ui/errorText` (or the domain's own key map such as `moveErrorKey`), not by `if (code === …)` in each screen.
  - *Invalidation belongs to the domain module:* the hook, or the module's `refresh.ts`, says which queries a write makes stale (`refreshTicket`, `refreshProject`), using the keys in `data/queryKeys.ts` (a key written inline in a screen fails `queryKeys.test.ts`). A write you made yourself is told to the refresh code (`noteOwnChange`) so its own echo from the socket does not read the same data again.
  - *Optimistic updates* (the Board move): hold the refresh of what is changed (`holdBoardRefresh`), cancel its reads, keep the value before, write the new one, and on failure put the old value back and say why; after success read the server's value once. Nothing optimistic without a rollback.
  - *A call that may need a recent sign-in* goes through `useAdminAction`, which re-asks for the password when the server says so, shows a readable failure and refreshes the lists.
- **Configuration.** Document a new environment variable, with its default, in [Configuration](configuration.md).
- **No secrets** or real personal data in code, tests or fixtures.
- **Dependencies** must be compatible with GPL-3.0-only: `make licenses` checks Rust crates against `server/deny.toml` and npm packages with `client/scripts/check-licenses.mjs`.
