# Doc home, key docs, doc adoption/move and the info panel (PFI-076, plans for 077-080, 085, 086)

Owner: knowledge worker. Branch `pfi6/knowledge`. Migration: `0012_pfi6_knowledge.sql` (only mine; working name, shipped as the "knowledge" section of `database/migrations/0008_after_v0_5_4.sql`).
Design: OpenPencil pages 04 (home), 05 (doc management), 10 (flows), 12 (doc flows), read-only.
PFI-074 (one tree, one Project; repair API) is already committed (33fbc9f) and is the base of everything below.

## 0. What exists today (evidence)

| Area | Fact | Where |
|---|---|---|
| Doc pages | `doc_pages(project_id, parent_id, visibility, scope_project_id, scope_team_id, deleted_at, updated_at, updated_by, created_by)`. Index on `(workspace_id, project_id) WHERE deleted_at IS NULL`. Sharing (`visibility` + participants) is separate from placement (`project_id`). | `0001_initial.sql` |
| Read rights | `visibility::doc_rights(conn, actor, ids)` (batch) is the single source of "may read / edit / manage". `visibility::docs` = the readable subset. A tree read must also keep "readable page under unreadable parent shown at top, no hint". | `core/src/visibility.rs`, `docs::tree` |
| Tree | `GET /v1/workspaces/{id}/docs/tree[?projectId]` returns every readable node (no pagination). Client groups by Project (`treeModel.groupByProject`, empty groups omitted). | `docs::tree`, `treeModel.ts` |
| Doc events (`domain_events`, never pruned today) | `doc.created`, `doc.updated` with `facts.source` = `materialize` (collab content) / `save` (explicit save) / `title` / `project`, `doc.version_created` (explicit version), `doc.comment_created`, `doc.moved`, `doc.layout_changed`, `doc.visibility_changed`, `doc.participants_changed`, `doc.deleted`. `facts.editorIds` on updates. Only index: `(target_kind, target_id, seq)` and `seq`. | `docs/*.rs`, `events.rs` |
| Comments | `doc_comments(page_id, author_id, created_at, deleted_at)`, index `(page_id, created_at, id)`. | 0001 |
| Versions | `doc_versions(page_id, version_no, created_by, created_at)` immutable, created only on request. | 0001 |
| Favorites | `favorites(user_id, kind, target_id, folder_id, position)`, kind already includes `DOC` (0005); API in `personal.rs`; client `FavoriteDocs` in `DocTree`. | |
| Pins | `project_pins(kind IN ('TICKET','URL'))` + `personal::{list_pins,add_pin,remove_pin}`, `can_manage_pins` designation, `PinsPanel` on the Project overview. | `personal.rs:744+`, 0001:727 |
| Search | OpenSearch `doc` kind, `project:` filter exists, readability re-checked per hit (`visibility::docs`). | `search/` |
| Home | `HomePage.recentDocs` = tree nodes sorted by `updatedAt` (not personal history; it is the tree, so no server cost). | `pages/homeModel.ts` |
| New-doc draft | One localStorage draft per user+workspace (`penfii.doc.newDraft.v1:<user>:<ws>`), title+content only. | `newDocDraft.ts` |
| Doc info panel | `DocAside` (outline, backlinks, info) is hidden while editing; full-width is a server page setting (`full_width`). | `DocPageView.tsx` |

Nothing records "a person opened a doc". Edits/comments by a person can be derived from real records.

## 1. Information architecture (home)

One home component, two scopes. Selecting nothing in the Docs screen (left "Docs" or a Project's Docs tab) shows the home;
the left tree is unchanged. Scope = `all` (workspace) or `project:<id>`. Same sections, project scope narrows every query.

Sections in priority order (page 04). Each card shows at most **N=5** rows (3 on narrow screens is CSS-only: fluid card grid,
no breakpoint-specific data), a "More" opens a full list (same route, `?home=<section>` + scope kept) with cursor paging (page size 30).

1. **Header**: title, "+ New doc" (existing `NewDocDialog`, scope-aware), central **search** (see §5).
2. **Continue working** (personal): real personal activity of the signed-in person, merged and grouped per doc (§3.2), plus the **browser draft** row
   (§3.4) shown first and visibly labelled "this browser only". Empty ⇒ card hidden when everything personal is empty (shows only the empty-state hint).
3. **Favorites** (personal): existing DOC favorites (existing endpoint), scope-filtered, readable only.
4. **Key docs** (shared): pins of kind `DOC` (§4). All scope = the participating Projects' key docs, grouped by Project, each group capped.
5. **Recent org activity** (shared): feed of §3.3. In project scope only that Project's tree.
6. **Projects** (all scope only): Projects the person participates in, readable-doc count, latest updated doc/time, link to the Project doc home. A final row
   "Not in a Project" for unassigned docs, so unassigned docs are never missing from discovery.

Empty state (page 04 "빈 문서 홈"): no docs at all ⇒ one empty panel with "create first doc" / "adopt an existing doc" (project scope). Sections with no data are not
rendered as empty cards (fluid grid fills by min card width, page 04 note).
States per card: loading skeleton, failure with retry (other cards keep working), empty (copy per section), permission lost (row disappears; if the *scope itself*
is lost → safe home = workspace docs home, p.10).

Navigation/return (page 10): `DocsScreen` selection stays in the URL (`?doc=`, `?draft=`, parent/edit/file/comment links unchanged). Home is "no doc selected, no draft".
Home button/back returns to the same scope with search text, "more" view, filters and scroll restored (home state lives in the URL search params +
`sessionStorage` for scroll). A direct doc link keeps the doc; its back/home target is the scope home.
`UnsavedBlocker` and the single browser draft are untouched.

## 2. Data sources, new tables, permission rules

Rule for everything: **readability is evaluated at read time with `visibility::doc_rights`** (never cached per person), project-scope reads additionally
require `require_project_participant` (same as the tree). Deleted docs and docs whose placement changed are re-resolved from `doc_pages` on every read.
No history is invented: only recorded events/rows.

### 2.1 Migration `0012_pfi6_knowledge.sql` (shipped in `database/migrations/0008_after_v0_5_4.sql`, section "knowledge: documents and backreferences")

```sql
-- Personal "opened" history: one row per person and doc, only the latest time (not a log).
CREATE TABLE penfii.doc_views (
    user_id      uuid NOT NULL REFERENCES penfii.users(id) ON DELETE CASCADE,
    page_id      uuid NOT NULL REFERENCES penfii.doc_pages(id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES penfii.workspaces(id) ON DELETE CASCADE,
    last_viewed_at timestamptz NOT NULL DEFAULT now(),
    view_count   integer NOT NULL DEFAULT 1,
    PRIMARY KEY (user_id, page_id)
);
CREATE INDEX doc_views_user_idx ON penfii.doc_views (user_id, workspace_id, last_viewed_at DESC, page_id);

-- Key docs are Project pins of a third kind.
ALTER TABLE penfii.project_pins ADD COLUMN doc_id uuid REFERENCES penfii.doc_pages(id) ON DELETE CASCADE;
ALTER TABLE penfii.project_pins DROP CONSTRAINT project_pins_check;
ALTER TABLE penfii.project_pins DROP CONSTRAINT project_pins_kind_check;
ALTER TABLE penfii.project_pins ADD CONSTRAINT project_pins_kind_check CHECK (kind IN ('TICKET','URL','DOC'));
ALTER TABLE penfii.project_pins ADD CONSTRAINT project_pins_check CHECK (
  (kind='TICKET' AND ticket_id IS NOT NULL AND url IS NULL AND doc_id IS NULL) OR
  (kind='URL'    AND url IS NOT NULL AND ticket_id IS NULL AND doc_id IS NULL) OR
  (kind='DOC'    AND doc_id IS NOT NULL AND ticket_id IS NULL AND url IS NULL));
CREATE UNIQUE INDEX project_pins_doc_uniq ON penfii.project_pins (project_id, doc_id) WHERE kind='DOC';

-- Feed reads: events by workspace/kind/time (the existing indexes are per target and by seq only).
CREATE INDEX domain_events_doc_feed_idx ON penfii.domain_events (workspace_id, occurred_at DESC, seq DESC)
  WHERE target_kind = 'DOC' AND event_kind IN ('doc.created','doc.updated','doc.version_created','doc.comment_created');
CREATE INDEX doc_pages_updated_idx ON penfii.doc_pages (workspace_id, project_id, updated_at DESC) WHERE deleted_at IS NULL;
```
(Unique pin index mirrors the ticket pin uniqueness; the exact existing unique indexes of `project_pins` are checked when writing the file.) No other table is added.
No columns are added to `doc_pages`. DDL is plain, depends only on 0001-0007.

### 2.2 Personal activity ("continue working", PFI-078)

Three real sources, merged per doc by the latest activity, each row carries `kinds` (VIEWED / EDITED / COMMENTED) and `at` per kind:
- **Viewed**: `recent_visits` rows of kind `DOC` (renamed from `doc_views` in `0009_after_v0_6_0`, PFI-149; the table also holds TICKET, CONVERSATION and PROJECT visits, see `server/crates/core/src/recent.rs`). Written by `POST /v1/docs/{id}/view` (idempotent upsert, `last_viewed_at=now()`, count+1), called by the doc screen once per
  open of a doc after content loaded and ≥ a short dwell (client debounce; server also ignores a second write for the same doc within 60 s to bound writes).
  The server requires readable; non-readable ⇒ 404, nothing written. The write is not an event and never touches `doc_pages.updated_at/revision`.
- **Edited**: `domain_events` `doc.updated` with `facts.source IN ('materialize','save')` where `actor_user_id = me` or `editorIds @> [me]`, plus `doc.created` by me.
- **Commented**: `doc_comments.author_id = me AND deleted_at IS NULL`.
Not synthesized: `updated_at`, title/project/layout changes. Before this migration (0008_after_v0_5_4) there is no view history; the card says "recent views appear from now on" only
when the person has none (no backfill).
Filter and render: join current `doc_pages` (live), apply `doc_rights.read`, project scope filter via current `project_id`, return title, Project name (only if the person
participates, same rule as search), path (ancestors that are readable; a hidden ancestor ends the path with "…" without a title).
Delete/retention: `DELETE /v1/docs/{id}/view` (me) and `DELETE /v1/me/doc-views` (all of mine) remove only `recent_visits` rows of kind `DOC` (docs, favorites, org feed unchanged).
Retention (PFI-149, replaces the 200-row / 180-day rule above): each person chooses 7, 30 or 90 days per Workspace (`recent_visit_settings`, default 90) and may switch recording off; at most 500 rows are kept per person and Workspace; an hourly sweeper (`recent::spawn_sweeper`) removes expired rows and rows whose target no longer exists. The Docs home card says when recording is off (`recording: false` in `GET /v1/workspaces/{id}/docs/recent`). The "edited" and "commented" sources look back 180 days. Originally: keep latest 200 rows per person+workspace, and drop rows older than 180 days; swept by the existing lifecycle sweeper (cheap indexed delete); account
removal / workspace-member removal deletes the person's rows (FK cascade on user; member removal handled where participant rows are revoked, `membership.rs`).
Own data only: no endpoint returns another person's views; admins/owners have no access; org feed never reads `recent_visits`.
Permission revoke: rows stay but are filtered at read; deleted/lost ⇒ not shown.

### 2.3 Org activity feed (PFI-080)

`GET /v1/workspaces/{id}/docs/activity?projectId=&kind=&cursor=&limit=` (limit ≤ 50, default 20, cursor `(occurred_at, seq)` via `paging`).
Kinds (closed set, no views): `CREATED` (`doc.created`), `EDITED` (`doc.updated` source materialize|save), `COMMENTED` (`doc.comment_created`), `VERSION` (`doc.version_created`).
Moves can be added later as `MOVED` (reviewed: useful for PFI-085 but not required; **excluded in v1**, decision recorded on 080).
Excluded: view, delete, visibility/participants/layout/title/project changes (never shown as content edits).
Pipeline per request: (1) read a bounded window of candidate events by the feed index (over-fetch ×3, loop until `limit` visible rows or window exhausted, hard cap 5 passes);
(2) **group** consecutive events of the same (doc, actor, kind=EDITED) within 30 min into one row (`count`, first/last time) — collaborative autosave bursts and
a materialize+save pair become one row; a version event inside an edit window stays its own row; (3) resolve current docs + `doc_rights.read` + scope (project scope =
docs whose *current* `project_id` = P, and caller participates in P); (4) actors are shown by display name under the same member-directory rules as comments.
Comment rows show doc title + a link to the comment (`?doc=&comment=`), **never the comment body** (body can contain a mention of a hidden thing; titles only, per the ticket's leak rule).
Deleted docs/comments, lost access, moved-out-of-project docs vanish at read time (current state wins, history of a doc the person cannot read is never leaked).
Backfill: the feed starts from existing events (they are real records); no synthesized rows. Retention: events are not pruned today; feed window default 90 days (query bound), configurable later.
Cost: index above + per-page batch `doc_rights` (existing batch function) — O(limit·passes), no per-row queries. Response cacheable client-side (TanStack `staleTime` 30 s);
refresh by the existing realtime changes feed (`doc.*` events already invalidate doc queries) — add `docs-activity` and `docs-home` keys to the same invalidation set.

### 2.4 Project/home counts (PFI-079)

`GET /v1/workspaces/{id}/docs/home?projectId=` returns the data of cards that are cheap and not paged: `projects[]` (id, name, `docCount`, `latest{docId,title,at}`),
`unassigned{docCount, latest}`, `keyDocs[]` (grouped by project), `favorites[]` (≤5), `continue[]` (≤5), `activity[]` (≤5). One round trip; each part is computed with its own
permission filter, and **counts use the same readability batch as the list**: `SELECT id,project_id FROM doc_pages WHERE workspace_id=$1 AND deleted_at IS NULL [AND project_id=$2]` → `doc_rights` → count in Rust.
(The tree endpoint already does this for the whole workspace per request, so the cost model is established; if a workspace is large, step 2 caches per request only, never per person.)
Which Projects are listed: Projects the person participates in (`require_project_participant` semantics) — a Project the person cannot take part in is neither listed nor counted,
and a doc shared more widely than its Project does not reveal the Project name (existing search rule) but still counts in "Not in a Project"? **No**: a doc placed in a Project the person does not
participate in is not "unassigned"; it appears only in search/links with no Project name. It is not counted in any card of the all-docs home (documented limitation, consistent with the tree
which groups by `projectId` and names it only for participants).
Unassigned docs are first-class: the "Not in a Project" row and the search (below) cover them (PFI-079 "not missing").
Tree policy (PFI-074): a tree has one Project, so counts per Project are counts of its trees; no cross-Project inheritance is guessed. Mixed legacy trees are listed by the repair API (074), not counted twice.

## 3. Search (PFI-077)

Central search = the existing search API (`kind=doc`, `project:` operator) scoped by the home scope (project scope adds `project:<id>`, all scope adds nothing), with sort
(`recent` = updated, `relevance`) and a Project filter dropdown (participating Projects + "Not in a Project"). Results are the existing readable-checked hits.
The left-tree search stays a local title filter over the loaded tree (different role: locate within the tree; the central search = full-text across scope). Opening a hit keeps the
home state for return (§1). No new search index.

## 4. Key docs (PFI-079): extend `project_pins`

- Add `doc_id` kind `DOC` (migration above). **Same** endpoints: `GET /v1/projects/{id}/pins`, `POST /v1/projects/{id}/pins` (new body field `docId`), `DELETE /v1/pins/{id}`, plus
  `PATCH /v1/projects/{id}/pins/order` only if reordering is not already supported — check at implementation (`position` exists; the existing PinsPanel's ordering API is reused,
  and keyboard up/down is added in the UI).
- Add: validation on `docId`: the doc exists, is live, belongs to the Project **now** (`doc_pages.project_id = project`), and the actor can read it (else 404 like tickets);
  managing = `can_manage_pins` (existing: admin or designated editor). Ordinary members only list/open.
- List: each DOC pin is re-checked per viewer with `doc_rights.read` and live/placement; a pin whose doc moved to another Project/unassigned or was deleted or is unreadable is
  **omitted for that viewer** (for managers too, but the manager's list view exposes "n hidden/broken pins" count without titles, so they can clean up; cleanup `DELETE /v1/pins/{id}` exists).
  On doc delete/move out of the Project the pin row is removed in the same transaction (`docs::delete`, `set_tree_project`, repair) — pins never dangle for long; the read filter stays as the safety net.
- Title is the live doc title (not stored); the path shows the readable ancestors. No URL retyping; the picker is "search by doc id/title in this Project's readable docs".
- MCP: `project_pin*`-style tools exist for pins? Check `crates/mcp/src/domains/project.rs`; add `docId` to the existing pin add tool, no new tool. (Reported with catalog bytes at implementation.)
- All-scope key docs = union over Projects the person participates in, grouped, each capped to 5 with "More" (project doc home), management only inside a chosen Project (p.04/PFI-079: "choose target Project").

## 5. Authoring contracts (PFI-077/078)

- New doc from home: parent = none, Project = home scope Project (project scope) or none (all scope); `NewDocDialog` unchanged; sharing separate (existing share scope).
  Template picks use existing templates and the existing create-from-template flow (no copy system).
- Draft (browser): extend the stored draft with `{projectId, parentId, shareScope}` (new storage key version `v2`, reads `v1` as "no context"); drafts never leave the browser.
  Resume re-validates: parent/Project readable + not deleted + same placement rule (074). If invalid ⇒ no silent re-homing: dialog "this draft's location is no longer available" with
  Keep editing (choose a new location) / Discard. A draft resumed in a different Project screen asks where to create it (default = original location). Starting a new blank doc while a draft
  exists asks Continue / Discard (explicit); templates use the normal create flow and never overwrite the draft.
- "Continue working" shows the draft row (label "This browser only"; not synced).

## 6. PFI-085 plan: adopt into a Project and move

Server (reuses 074 policy; one core function so web/API/MCP agree): extend `POST /v1/docs/{id}/move` with optional `projectId` (key present vs absent distinguishes "unchanged" from "no Project")
and keep `parentId`/`beforeId`. Semantics (one transaction, one tree lock as today):
1. Target Project P (or none) and target parent Q (or none = top level of P).
2. If Q given, Q.project must equal P; else `doc_project_mismatch`.
3. If P differs from the page's current Project: the page must be (or become, by this same call) the root of its subtree — a non-root page moves to top level of P in this call (so a
   child → "top-level of Project" is one action). Whole subtree takes P (074's `set_tree_project` rules: manage on every page below, subtree must not be mixed, participation in P).
4. Edit right on the page for the parent move; manage for the Project change (existing split preserved); sharing/participants untouched.
5. Response/preview: new `POST /v1/docs/{id}/move-preview` (same body, no writes) returns `{subtreeSize, blockedBy: [{code}] , willChangeProject, resultingPath}` using the same function in dry-run
   mode, so the confirm dialog and the execution cannot disagree; counts don't name unreadable pages. Execution re-validates (version/hierarchy changed ⇒ 409 with refreshed preview).
Client: the existing More ▸ Move dialog becomes "Project + position" (Projects incl. "No Project" and empty Projects; valid parents only: same-Project, not self/descendants), group-header drop = top level of that Project,
doc-row drop = child of that doc (auto-suggested in the dialog first for drag; confirmation shown with impact summary), keyboard path = the dialog. Success: same id; full tree refresh; if the doc left the current
Project scope show "Open in new location". Cancel/failure keeps selection, tree, and dialog input. Mixed-legacy blocks show the repair link (074 repair API; UI for repair lives in the same dialog family: "this page is in a different Project than
its parent — Adopt / Detach", reusing `/docs/project-conflicts`).
Events: `doc.moved` gains `oldProjectId/newProjectId`, one `doc.updated source=project` per page as in 074 (home/feed ignore these).

## 7. PFI-086 plan: collapsible info panel

Client only. `DocAside` toggle in the reading header (button with accessible name + tooltip, `aria-expanded`, `aria-controls`); state in `localStorage` key
`penfii.doc.aside.v1:<userId>` (per account, per browser; never server, never `doc_pages`); default open. Editing keeps the current auto-hide (not stored); returning to read restores the person's choice.
Collapsing returns the width to the body (grid column collapses; reading width / `full_width` logic untouched — the max reading width stays as is). Narrow screens: the existing info sheet; closing it
restores the doc scroll position; picking an outline entry scrolls to the heading, then closes the sheet. No effect on revision/updated_at/versions (no request is made).
Reuses the ticket detail panel toggle pattern (to be matched in code), and ui's primitives when published.

## 8. APIs summary (new/changed)

| API | Ticket | Notes |
|---|---|---|
| `GET /v1/workspaces/{id}/docs/home?projectId=` | 077/079 | aggregate cards (≤5 each) |
| `GET /v1/workspaces/{id}/docs/activity?projectId=&kind=&cursor=` | 080 | org feed, paged |
| `GET /v1/workspaces/{id}/docs/recent?projectId=&kind=&cursor=` | 078 | my views/edits/comments, paged |
| `POST /v1/docs/{id}/view`, `DELETE /v1/docs/{id}/view`, `DELETE /v1/me/doc-views` | 078 | my history only |
| pins: `docId` on `POST /v1/projects/{id}/pins`; DOC items in `GET` | 079 | extends existing |
| `POST /v1/docs/{id}/move` (+`projectId`), `POST /v1/docs/{id}/move-preview` | 085 | uses 074 policy |
| `GET /v1/workspaces/{id}/docs/project-conflicts`, `POST /v1/docs/{id}/project-conflict-repair` | 074 (done) | repair |
MCP: no new tool for views/feed (personal UI aids; classified `web`/`other` in the coverage tables). `doc_move` gains `projectId`; pin add gains `docId`; descriptions only → minimal catalog bytes. (Final numbers reported after implementation.)

## 9. Caching, pagination, realtime

All lists cursor-paged (`paging.rs`), home aggregate ≤5/card. Client: TanStack Query keys `docs-home`, `docs-activity`, `docs-recent` (appended to `queryKeys.ts`),
`staleTime` 30 s; invalidated by existing doc/pin/favorite realtime events and by my own mutations (view delete, pin change, move). No server-side per-person cache (permissions would be stale).
View beacon fire-and-forget (errors silent); never blocks reading.

## 10. Test plan

Server (integration, `sqlx::test`): feed shows only real events, groups collab bursts, hides views/title/layout/visibility/project changes, filters by project and kind, pages stably across cursor;
restricted/unreadable docs, lost access, deleted docs, moved-out-of-project docs, hidden ancestors never leak (title, count, path); counts equal the readable list; unassigned docs counted/listed;
person A's views invisible to B and to admins; view delete only removes the row; retention sweep; pins: DOC pin needs manage, readable doc in the Project, survives reorder, disappears on delete/move-out/unreadable,
existing TICKET/URL pins unchanged; move+project in one call (root, child→top, mixed tree blocked, no manage below blocked, participation required, preview == execution, concurrent change ⇒ 409); idempotent create retry unchanged;
MCP parity (doc_move/pins), openapi contract test, coverage test, catalog size test.
Client (vitest): home states per card (loading/error/empty/data), scope handling, draft v1→v2 resume/invalid location, return-to-home state, move dialog/drop targets (keyboard), aside toggle persistence per user, no request on toggle.
E2E at integration (lead): Playwright on the seeded stack: all/project home, search/more/open/back, draft resume, move by drop and dialog, aside on desktop/mobile 320 px.

## 11. Open decisions (for the lead)

1. Moves (`doc.moved`) are **excluded** from the org feed in v1 (reviewed per the ticket); say if you want them.
2. A doc placed in a Project the person doesn't participate in is not counted anywhere in the all-docs home (only reachable by search/link). Confirm.
3. Retention values proposed: views 200 rows/person/workspace and 180 days; feed window 90 days; grouping window 30 min.
4. Repair UI for 074 is planned inside the 085 move dialog family (API already exists).
5. Review the migration number/shape: 0012 (shipped in 0008_after_v0_5_4) adds `doc_views`, `project_pins.doc_id` (+constraint changes), two indexes. No dependency on other pfi6 files.

## 12. Measured (PFI-080 #8, PFI-081 #10)

2026-12-11, dev `f9a1515` ("before") and the same with the Doc home event indexes (a section of `0008_after_v0_5_4.sql`) and the query changes
of `core/src/docs/home.rs` ("after"). Loopback containers only: PostgreSQL 17.12 with the default settings of
`docker/compose.yaml` (tmpfs data), `core-api` release build, HTTP on 127.0.0.1.

**Dataset** (one Workspace, seeded by SQL after the owner, the member and the Projects were made through the product):
200 active members in 10 Teams; 50 Projects, each shared with one Team plus three direct grants per member; the
restricted member takes part in 7 of them. 20,000 Docs (19,600 live, 10 % in no Project, trees up to 5 deep): 55 %
`WORKSPACE`, 27 % `PROJECT`, 18 % `RESTRICTED` with three participants each (the restricted member on 1 in 20).
2,020,100 `domain_events` over 120 days in time order: 1.72M Doc events (1.1M saves, 300k co-edit materializations of
v0.5.4 and before, 80k title/Project changes, 100k comments, 20k versions, 20k creations, 100k other Doc kinds) and 300k
Ticket events. 100,000 Doc comments (5 % deleted), 40,000 `doc_views` (200 per person, the most kept), 250 key docs.

**HTTP** (ms; p50 / p95 of 60 calls after 3 warm-ups; "before" of 20 calls; owner = Workspace owner in every Project,
member = restricted member; limits as the client sends them: 8 on the home cards, 30 in "More"):

| Endpoint | before owner | before member | after owner | after member |
|---|---|---|---|---|
| `docs/home` (all) | 59 / 67 | 98 / 101 | 71 / 77 | 102 / 116 |
| `docs/home?projectId` | 3 / 4 | 3 / 4 | 4 / 5 | 4 / 5 |
| `docs/activity?limit=8` | 178 / 184 | 180 / 190 | 3 / 4 | 3 / 4 |
| `docs/activity?limit=30` | 179 / 186 | 182 / 188 | 3 / 4 | 3 / 5 |
| `docs/activity?projectId&limit=8` | 1093 / 1133 | 1091 / 1103 | 20 / 23 | 15 / 19 |
| `docs/activity?kind=VERSION&limit=30` | 1102 / 1206 (6 rows, list ended) | 1104 / 1135 (2 rows, list ended) | 4 / 4 (30 rows) | 5 / 5 (30 rows) |
| `docs/recent?limit=8` | 147 / 162 | 146 / 207 | 16 / 20 | 18 / 19 |
| `docs/recent?limit=30` | 197 / 219 | 197 / 209 | 17 / 19 | 18 / 19 |
| `docs/recent?kind=EDITED&limit=30` | 192 / 199 | 199 / 212 | 16 / 18 | 17 / 19 |
| `docs/recent?projectId&limit=8` | 199 / 212 | 197 / 206 | 13 / 15 | 14 / 15 |

After: the feed's pages 2 to 40 by cursor (50 rows each) 3-7 ms; "continue working" by cursor 19-23 ms a page; the
feed of a new Project (one page) 2 ms and of an empty one 2 ms. The migration built the three indexes in 1.0 s
(`domain_events_doc_target_feed_idx` 77 MB, `domain_events_doc_editors_idx` 6.4 MB, `domain_events_doc_creator_idx`
0.8 MB, next to the feed index of 0008 at 136 MB).

**Plans** (`EXPLAIN (ANALYZE, BUFFERS)`, generic plans as the server's prepared statements use them):

- Feed, before: `Parallel Seq Scan on domain_events` of 1.15M rows and a top-N sort, 197 ms a pass (58k buffers). The
  partial index `domain_events_doc_feed_idx` (0008) was never used: the query wrote the kinds as `IN (...) OR
  (event_kind='doc.updated' AND ...)`, which Postgres does not prove implies the index's `event_kind = ANY (...)`. A
  Project or kind filter was applied after reading, at most six batches of 100 events, so the list could stop with
  `nextCursor: null` while older rows existed.
- Feed, after: `Index Scan using domain_events_doc_feed_idx`, the cursor an index condition (`occurred_at <= $3`): 0.08 ms
  for the first 100 events, 1.7 ms for 100 `VERSION` events. One Project: `doc_pages_project_idx`, then per page
  `domain_events_doc_target_feed_idx` (newest first, at most a batch), merged: 36 ms for a Project of 331 active pages,
  0.04 ms for an empty one. Walking the Workspace's feed for a Project instead read the whole window for a quiet
  Project (2.0 s, 1.15M index entries).
- Continue working, before: the edits were found by `Parallel Seq Scan on domain_events` (131 ms of 140 ms).
- Continue working, after: `Bitmap Index Scan on domain_events_doc_editors_idx` (GIN on `facts->'editorIds'`; every
  content change names its writers, the actor among them, since v0.1.0) and `domain_events_doc_creator_idx`, plus
  `doc_views_user_idx` and `doc_comments_author_idx`: 31-34 ms with EXPLAIN's own overhead, 16-18 ms over HTTP.
- Home (all): reads every live page (`Seq Scan on doc_pages`, 19,600 rows, 9 ms) and checks the person's rights on all of
  them (`visibility::doc_rights`: 80 ms for the owner, 148 ms for the restricted member, mostly `in_share_scope` of the
  `PROJECT` pages). Not changed: it is under 120 ms at p95, but it grows with the number of pages (about 5 ms per
  thousand); a Workspace far beyond 20,000 pages would need the counts cached per request or computed in SQL.

`server/tests/integration/api/doc_home.rs` keeps this: `the_home_reads_events_by_their_indexes_whatever_the_parameters`
checks the generic plans on a Workspace of the same shape (40,000 events), and
`a_long_run_of_rows_the_reader_may_not_see_ends_a_page_not_the_list` the cursor after a short page.
