# Markdown-first (PFI-096) and the PFI-049~103 round: handoff

State of `dev` at the end of round 8, the final product validation (2026-12-11). The Penfii tickets carry the per-ticket status; this file is the shared
technical picture for the agents that continue. Read with:

- [CONTRACT.md](CONTRACT.md): the binding Markdown contract (fields, reference grammar, restricted placeholders, MCP wrapper,
  webhooks, migration). Code comments cite its sections as `CONTRACT.md <n>`.
- [DECISIONS.md](DECISIONS.md): the lead's decisions M1-M68 and the gate plan (G1-G4).
- [legacy-removal.md](legacy-removal.md): what PFI-103 removed on the client, with the BEFORE bundle numbers.
- [consumers.md](consumers.md): each consumer of Markdown bodies (screens, API, MCP, webhooks, search, notifications,
  Copy/Move/Mirror, automation, upgrade), where it reads or writes Markdown, and its evidence on f9a1515, with the gaps.
- [../design/README.md](../design/README.md): the design records of the round (workflow, automation, transfer, doc home,
  back-references, stakeholders, responsive contract).

## What is on dev

- Storage: every body is `*_md` TEXT. `admin-cli migrate` converts v0.5.4 JSON bodies in Rust (batched, idempotent, stops on
  failure), then, only after a complete conversion in the same run, rebuilds Doc back-references and drops the JSON body
  columns and the v0.5.4 co-editing tables (M17). core-api refuses to start on unconverted rows.
- HTTP: `bodyMd` / `descriptionMd` / `contentMd`; old names answer `400 content_field_renamed`. `POST /v1/markdown/convert`.
- MCP: `{format, value}` inputs everywhere, reads return Markdown with `format` and `contentVersion: 2`; `doc_text_edit`
  replaces `doc_blocks_edit` (stub answers `tool_replaced`); `richtext` input accepted until v0.7.
- Restricted placeholders (`penfii:restricted/<token>`, HMAC sub-key of the instance key) on every viewer output.
- Webhooks: plain literal by default, Markdown opt-in, no mentions, Ticket/Doc/file links refused.
- Client: shared `MarkdownView` (react-markdown + GFM, Shiki, lazy Mermaid) and `MarkdownEditor` (textarea, Write/Preview,
  toolbar, `@`/`:`/`/` menus) used by Docs, Tickets and chat. Yjs live co-editing is removed (server and API).
- Upgrade rehearsal from v0.5.4: `scripts/upgrade/v054.py` (disposable `qa-pfi103-*` databases, backup, migrate, Markdown
  reads through the upgraded API, forced failure then fix and rerun to completion, restore). It passes on dev 743c641.
- Docs: `docs/api.md#markdown`, `docs/self-hosting.md` "From v0.5.4 to v0.6.0", `docs/mcp-tools.md`, CHANGELOG Unreleased,
  user guide `docs/user-guide/markdown(.ko).md`.

## Round 7 (2026-12-10..11)

- Five workers (Sonnet; E2E on Codex), each on its own worktree and `pfi7/*` branch; the lead reviewed and merged.
- Product fixes found by the final gates: Project writer locks are `FOR NO KEY UPDATE` (two writers of one Project
  deadlocked; PFI-070), a send ends the composer's Draft in the same transaction (sent text came back after a reload;
  FEA-094/PFI-102), the sign-in page makes no session check right after signing out in that tab (PFI-021), a failed or
  cut-off module preload is retried and never an uncaught error (PFI-088), `lettre` 0.11.26 (RUSTSEC-2026-0665..0669).
- Found by the closure audit (`coord/reports/ticket-final.md`) and fixed: the Project Ticket list and MCP `board_get`
  handed out unmasked descriptions (M36); automation writes did not reach open Boards, Plans and status counts (PFI-073);
  browser Back dropped an edited ticket description (PFI-049); the Doc home feed never used its index and could end early
  (migration 0008, M35, measured in `docs/design/doc-home.md` §12); Planning, the Sprint report and phone Search scrolled
  sideways (PFI-091). Built: Mirror drag and List rows (PFI-058, M36), shell panes on the common resize hook (PFI-089).
- New records: [consumers.md](consumers.md) (every Markdown consumer and its evidence),
  `docs/design/responsive-report-pfi090.md` (flows per size and role).
- Test fixes: server tests no longer depend on machine speed (events, upload budget, invitations, db_errors, realtime,
  readyz); E2E specs follow the profile menu's `menu`/`menuitem` roles and order their races (no retries, no timeouts).
- Local CI's Node container mounts the whole checkout, as GitHub has it (client tests read `contracts/`).
- `scripts/upgrade/v054.py` also finishes a fixed failed upgrade and reads converted bodies through the API. Run it with
  plain `python3` (not `-I`): it imports `seed_v054` from its own folder.

## Round 8: final product validation (2026-12-11)

- The production build ran in a persistent Docker Compose stack of its own (`coord/qa/`, port 18090, separate from the E2E
  stacks) with seeded realistic data: 14 people in several roles, 6 Projects (one private), 10 channels, DMs, threads,
  Docs, attachments, automation, Korean, English and mixed text, long titles, empty and bulk data. Five workers (Sonnet;
  the independent reviewer on Codex) used it as real people in Chromium, Firefox and WebKit, from 390 px to 4K, light and
  dark; the lead checked the representative flows and every merged screen before it went on.
- Security fixes: automation text no longer carries a private-channel ticket's key or title to people who may not read it
  (M64); someone taken off a restricted Doc cannot attach its file elsewhere (M65); the Board socket replay no longer sends
  a moved or mirrored ticket's id and revision to people without access; the Inbox place never names a private channel
  one has left. The first three also exist in versions already running elsewhere.
- Writing and data safety: no control drops a person's text without asking (M63); a conflicting save keeps the person's
  text and offers re-apply (Myers diff, hidden references are never paired by a guess), discard and overwrite, each asked;
  sign-out names what it would remove and leaves nothing written on any tab after it (M62); nothing is saved while a
  select is browsed with the keyboard (State is a menu; roles and properties save on Enter or leaving, with a note).
- UX: Inbox rows say who and where in two lines and Back returns to the same row; unread line and the way back to it;
  skip links to the page and to the message box; the ticket panel opens with the focus on its heading (M66); the strict
  workflow review names every reachable dead end; the @ list says where a Doc or ticket is; a new Doc's place is chosen
  next to who can read it; the Doc path keeps to its room; a popover that can sit in a clipping row floats (`<Popover
  float>`), and `client/apps/e2e/support/reachable.ts` hit-tests that every choice can be seen and pressed (Playwright's
  click scrolls clipped boxes and does not notice a cut-off menu).
- Proposals left as tickets (out of scope): PFI-105..109.

## Checks at the handoff commit

See the final report of the round (lead) for the commit and tree SHA that `make ci-status` printed. Measured this round:

- `make ci` + `make ci-status`: PASS (all jobs, including both server test shards and supply-chain scans).
- Server: integration 761+ passed (4 ignored), core 212; clippy `-D warnings`, fmt, deny, shear clean.
- Client: vitest 1,827 passed (215 files), typecheck, eslint, knip, licences, contract types; build OK.
- Bundle: first load 199,037 B gzip, 660,652 B raw (+ larger catalog 68.8 KB gzip = 267.8 KB), budget OK. BEFORE (dev
  e0d272e): 238.7 KB gzip, over budget. Mermaid's elk chunk (1.5 MB, lazy) is the largest asset.
- Full Docker E2E (Chromium, Firefox, WebKit, `E2E_MULTI_USER=1`): see the final report for the last run's counts.
- Upgrade rehearsal from v0.5.4: 14 PASS (seed, backup, 11 migrations, conversion counts and listed losses, M17 drop only
  after a complete conversion, forced failure refused, fixed rerun completes, second rerun no-op, reindex, Markdown reads,
  restore to a working v0.5.4).

## Known open items

1. **Not verified**: real OS/phone IME, iOS Safari, screen readers, physical touch devices and OS display scaling, a real
   27-inch UHD screen, Firefox/WebKit clipboard, upload retry/cancel, browser auto-scroll while dragging a Doc to
   "More projects…" in a long tree (the E2E uses a tall window), role variants of the ticket-field settings beyond
   owner/admin, the receipt sweep's time on a large production `commands` table, a real external MCP client against
   this build (the evidence is the server's MCP tests), `docs/home` counts on Workspaces far larger than 20,000 Docs
   (linear, about 5 ms per 1,000 pages).
2. **PFI-093** (design): the OpenPencil document "Penfii-v0.6.0" is suspected affected by the duplication issue; it was not
   opened. Needs a copy made by the owner in the web UI, then a read-only check on the copy.
3. **PFI-074 #8** production repair of existing Doc trees needs the operator's approval (M31).
4. **sqlx hidden API**: `db_errors.rs` uses `PoolOptions::parent` (`#[doc(hidden)]`, what `sqlx::test` uses); recheck on
   a sqlx upgrade.
5. **Release steps** (owner approval needed): merge to `main`, tag, GitHub Release, Docker images, deploy.

## Development machine after the format (Ubuntu 26.04 server, 2026-12-10)

The round continues on an Ubuntu 26.04.1 LTS server (x86_64, 32 CPUs, 59 GB RAM). What was installed and how, so the machine
can be rebuilt; no secret is recorded here.

| Tool | Version | Source |
| --- | --- | --- |
| Rust (rustfmt, clippy) | 1.101.0 | rustup, pinned by `server/rust-toolchain.toml` |
| cargo-deny, cargo-shear, sqlx-cli | 0.20.2, 1.14.0, 0.8.6 | `make -C server tools` (release binaries checked by SHA-256) |
| Node.js / npm | 24.24.0 (default), 22.24.0 (CI's) | nvm (checksums verified by nvm) |
| Docker Engine, Compose | 29.10.2, 5.8.1 | download.docker.com apt repository (signed) |
| PostgreSQL client (`psql`, `pg_restore`, for `scripts/upgrade/v054.py`) | 18.7 | Ubuntu archive `postgresql-client` |
| Playwright browsers | 1.66.1: Chromium, Firefox, WebKit | `npx playwright install` + `npx playwright install-deps` (Ubuntu packages) |
| Playwright CLI | bundled | `npx playwright cli` (no global install) |

- WebKit runs on this host (it did not on the old one), so `E2E_BROWSERS=chromium,firefox,webkit` and `E2E_MULTI_USER=1` run
  without `PW_EXTRA_LIBS`.
- The account is in the `docker` group and the group is effective in the login session; no ACL on the Docker socket is needed.
- Several E2E stacks at once can use up Docker's default address pools ("all predefined address pools have been fully
  subnetted"); it clears when the other runs end. Run full E2E runs alone (`flock -x ~/.cache/penfii-locks/e2e.lock`).
- gitleaks, Grype and Syft run from their pinned container images inside `scripts/ci/`; nothing to install.
- Baseline on dev e0d272e here: `make -C server integration` 700 passed / 4 ignored, core 206 (4 min). Client typecheck and
  eslint pass; `knip` failed on the PFI-103 legacy leftovers then (removed in round 7).
