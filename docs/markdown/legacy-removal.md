# PFI-103 legacy removal list (prepared by ui, ui-17; client part done in pfi7/content-cleanup, see 0b)

Measured on dev 266dbdf (clean worktree, `npm ci`, `vite build`, `scripts/check-bundle-size.mjs`) and read from the tree.
Authority for what is legacy: CONTRACT.md + PLAN.md G4. Owners are a suggestion; the lead decides.

## 0. BEFORE numbers (dev 266dbdf)
| Measure | Value |
|---|---|
| First-load JS (14 files) | 700,524 B raw / 210,026 B gzip; with largest catalog 275.7 kB gzip |
| `npm run budget` | FAILS: renderer/Mermaid text in the first load (`index-*.js`); gzip+catalog 275,727 > 275,000 (raw 700,524 passes; the 810,680 seen earlier was before dev's current state) |
| dist total | 5,305,809 B (102 files); JS 4,818,600 raw / 1,196,955 gzip; CSS 467,397 raw |
| Per owner, all JS (source-map estimate, raw/gzip) | BlockNote 409,035/121,282; ProseMirror 272,676/83,710; TipTap 167,466/52,860; Mantine 126,687/37,564; emoji-mart 76,773/27,373; @floating-ui 58k raw; markdown stack 31,293/10,402 (renderer not yet in dev's build); Yjs: not a client bundle member (test-only dev dependency) |
| Legacy chunks | `DocMentionMenu-*.js` 631 kB/187 kB gz (BlockNote+Mantine+PM); `MentionList-*.js` 360 kB/110 kB (PM+TipTap); `richtext-*.js` 221 kB/73 kB (TipTap+highlighter); `native-*.js` 429 kB/83 kB (emoji-mart data); `DocMentionMenu-*.css` 231 kB/37 kB; `AttachButton` chunk carries BlockNote bits |
| npm tree | 691 unique packages (`npm ls --all`), 633 install paths, node_modules 587 MB. 103 packages are reachable from BlockNote/TipTap/Mantine/Yjs roots; **93 only through them** (removable), 10 shared. The 93 are listed in section 6. |

For comparison, pfi6/ui at c6a3b79 (chat on the shared Editor/Renderer, renderer lazy): first load 647,578 B raw / 194,563 B gzip (+catalog 260.3 kB), `npm run budget` OK. The dev budget failure comes from the chat view importing the renderer eagerly; fixed in c6a3b79 by lazy `MarkdownView`, `referenceSpans`, `markdownExcerpt`. Note: the renderer (mermaid 5.3 MB raw, in lazy chunks only) is on top of the numbers above, so after-removal totals must be compared with the renderer in.

## 0b. AFTER numbers, client (pfi7/content-cleanup, measured on this machine, same commands: `npm ci`, `npm run build`, `npm run budget`)
BEFORE here is dev e0d272e on the same machine (it differs from section 0, which is dev 266dbdf before G3).

| Measure | BEFORE (dev e0d272e) | AFTER (pfi7/content-cleanup) |
|---|---|---|
| `npm run budget` | FAILS: initial 788,795 B raw / 238,657 B gzip; with catalog 305.1 kB | OK: initial 649,765 B raw / 195,676 B gzip; with catalog 262.1 kB (budgets unchanged: 800,000 / 235,000 / 275,000) |
| Cause of the failure | The sidebar page tree (`DocTree`, eager) imports `NewDocDialog`, whose template preview imported `DocMarkdown` -> `markdown/excerpt.ts` -> unified/remark/micromark/mdast (about 140 kB raw / 43 kB gzip) since G3 | The preview is a lazy chunk (`NewDocDialog.tsx`); the parser loads with the first Markdown body |
| Largest catalog (gzip) | 66,454 B | 66,471 B |
| dist total (no source maps) | 9,085,638 B, 206 files | 9,074,461 B, 211 files (the lazy split adds chunks) |
| dist JS / CSS | JS 8,828,873 raw / 2,392,790 gzip; CSS 236,716 B | JS 8,822,829 raw / 2,387,014 gzip; CSS 231,583 B |
| npm tree | 682 unique packages (`npm ls --all`), lockfile 682 `node_modules/` entries, node_modules 581 MB | 603 unique, lockfile 612 entries, node_modules 484 MB (70 packages removed by `npm install`) |
| knip | 15 unused files, 3 unused dependencies, 10 unused exports | clean |
| vitest | 1,709 tests (212 files) at the handoff | 1,676 tests (201 files): the removed files' own tests went with them; new tests for IME composition, the More menu, the shortcut help, menus after Escape, tab focus, the diagram queue and the PFI-050 address rules (splitLinks tests run on live code again) |

Why dist barely shrinks: at e0d272e no screen imported BlockNote/TipTap any more (only tests and dead files did), so they were
already tree-shaken out of the build; the chunks `DocMentionMenu-*`, `MentionList-*`, `richtext-*`, `native-*` were already absent.
The removal shows in the dependency tree, the install size and knip, not in the shipped bytes.

Removed (client): packages `@blocknote/core`, `@blocknote/react`, `@tiptap/{core,extension-placeholder,pm,react,starter-kit,suggestion}`,
dev `y-prosemirror`, `y-protocols`, `yjs`, root `overrides`; `npm ls @blocknote/core @tiptap/core yjs prosemirror-view @mantine/core emoji-mart` is empty.
The `richtext/` directory is gone: the renderer helpers (CodeBlockView, codeLabel, highlight, highlightCache, InternalLink,
internalLinkParser, env, useReferenceText; `reference.ts` as `referenceTarget.ts`) moved to `markdown/`, `focusOnOpen` to
`modules/markdown-editor/`; the TipTap editor, its adapter/parse/text/autoLink/url/shortcuts and RichTextView with their tests were
deleted, as were the dead Docs files (schema, chips, docContext, draftModel, ReferencePicker, golden + doc-golden.json (the server keeps
its own copy in `server/crates/core/fixtures/`), draftEditor test, docEditor.css), `comments/commentBody.ts`, `ui/useColorTheme.ts`,
and the CSS of the old editors (`.rich-*`, `.ProseMirror`, `.tiptap`, `.bn-*`, `.mention-*`, `.doc-chip*`, `.doc-help-bar`).
Kept on purpose: the `RichTextEnv` names (only the files moved: renaming touches many files of other areas); the KEEP_OUT
patterns for ProseMirror/BlockNote in `scripts/check-bundle-size.mjs` (they guard against re-adding them); two composer rules in
`styles.css` that say `:not(.rich-editor)` (dropping it lowers their specificity and lets `.composer > .file-drop-overlay` win, a
visible change that needs a browser check first).
Moved instead of deleted: the "Keyboard shortcuts" entry the old Doc editor had is a toolbar item of the shared Editor (every area),
and the help lists the shared Editor's own chords (no underline).

## 1. Removal order (each step ends green: `make ci`, then the proofs in section 7)
1. **Gate**: all four content areas read and write only `*_md` (G3 done on dev) and the upgrade conversion (`admin-cli migrate`, `markdown_migration.rs`) has run on a v0.5.4 backup with 0 rows left unconverted (check in section 7.1).
2. **Client screens off the old editors**: Docs (`DocEditor`/`BlockNoteSurface`/`FormatBar`/`DocMentionMenu`/`schema`/`suggestionItems`/`docUploads`/`useDocUploads`), Tickets (`TicketDescriptionEditor` BlockNote surface, `ticketDescriptionContent`), comments (`CommentEditBox`, `CommentsTab`, `DocComments`, `commentBody`) move to the shared Editor + `MarkdownView` (knowledge/tickets own these; ui helps with the Editor props).
3. **Delete client legacy code and CSS** (section 2, 3), then drop packages (section 4) and regenerate `package-lock.json` (maint/ui only, M9).
4. **E2E selectors** (section 5) updated in the same commit as the screen they belong to, so no spec is left red between steps.
5. **Server read paths first**: stop serving/accepting rich-text fields (HTTP + MCP), then delete Yjs collab (WS route, hub, config), then rich-text modules, then SQL (section 6). Order inside the server: HTTP/MCP surface -> `docs::collab` + `/v1/docs/{id}/collab` -> `docs/yjs.rs`, `docs/content.rs` rich-text parts, `legacy_markdown.rs` -> `conversation/richtext.rs` -> migration SQL.
6. **DDL last, in one new section at the END of `0008_after_v0_5_4.sql`** (never edit 0001-0007): drop old JSON columns after the release that converted them was verified (see 7.1; this needs the owner's decision because it removes the rollback path to v0.5.4 data).
7. Docs/CHANGELOG/OpenAPI/MCP tool docs, `docs/configuration.md` env vars, known-limitations.

## 2. Client: files to delete or rewrite (packages/client/src)
Delete (BlockNote/TipTap surface):
- `richtext/RichTextEditor.tsx`, `editorExtensions.ts`, `adapter.ts` (+`adapter.test.ts`), `codeCommands.ts` (+test), `autoLink.ts`(+test), `linkPaste.ts`, `linkInputIme.test.tsx`, `editorCommands.test.ts`, `MentionList.tsx` (check: also used by `DocMentionMenu` only), `empty.ts`, `fence.ts`, `text.ts`, `parse.ts`, `shortcuts.ts` only if ShortcutHelp no longer needs it (it does: keep or move), `RichTextView.tsx` (+test), `formattedRichText.test.ts`, `internalLinkParser.ts` (+test), `richTextView.css`, `index.ts` re-exports of the above.
- `modules/docs/`: `BlockNoteSurface.tsx`, `DocEditor.tsx`, `FormatBar.tsx`, `DocMentionMenu.tsx`, `schema.tsx`, `suggestionItems.ts`, `docUploads.ts`, `useDocUploads.ts`, `golden.ts`, `golden.test.ts`, `doc-golden.json`, `draftEditor.test.ts`, `draftModel.ts` (+test) if only JSON, `templateText.ts` if JSON, `docLive.ts` (+test, Yjs/live collab dead on client, M11), `docEditor.css`, `docReading.css` selectors for `.bn-*`/`.ProseMirror`.
- `modules/work/`: `TicketDescriptionEditor.tsx` BlockNote parts, `ticketDescriptionContent.ts` (+test) JSON helpers.
- `modules/comments/commentBody.ts` JSON helpers (`isEditableRichText`, `isFormattedRichText`, `mentionedUserIds`), `CommentEditBox` use of `RichTextEditor`.
- `test/richEditor.ts` (TipTap test helper), `modules/conversations/mention.test.tsx` TipTap import if still there.
Keep and move (still used by the new renderer): `richtext/CodeBlockView.tsx`, `InternalLink.tsx`, `reference.ts`, `env.tsx`, `useReferenceText.ts`, `highlight*.ts`, `url.ts`, `focusOnOpen.ts`, `shortcuts.ts` -> `markdown/` or `shared/` (rename so no `richtext/` directory remains). `DisplayNames`, `MentionCandidate` types move with them.
Proof it is complete: section 7.2.

## 3. CSS selectors to remove
`.bn-*`, `.ProseMirror*`, `.tiptap*`, Mantine (`.mantine-*`, `--mantine-*`) in `styles.css`, `modules/work/work.css`, `modules/docs/knowledge.css`, `docReading.css`, `docEditor.css`, `richtext/richTextView.css`; classes such as `.ticket-description-blocknote`, `.rich-text-*`, `.doc-editor-*` (list by `grep -n` per file; the built `DocMentionMenu-*.css` 231 kB must disappear from dist).

## 4. Packages
Remove from `packages/client/package.json`: `@blocknote/core`, `@blocknote/react`, `@blocknote/mantine`, `@mantine/core`, `@mantine/hooks`, `@tiptap/core`, `@tiptap/extension-placeholder`, `@tiptap/pm`, `@tiptap/react`, `@tiptap/starter-kit`, `@tiptap/suggestion`, dev: `y-prosemirror`, `y-protocols`, `yjs`. Root `package.json` `overrides` for `@tiptap/core`, `@tiptap/pm`, `@tiptap/extension-bubble-menu`, `@tiptap/extension-floating-menu`. Keep (renderer): `react-markdown`, `remark-*`, `unified`, `mermaid`, `shiki`, `@shikijs/*`, `github-slugger`, `@types/mdast`. `emoji-mart` data chunk `native-*.js` (429 kB): check whether the shared Editor emoji provider still needs it; if only the old editor did, drop it (dependency arrives via BlockNote). `knip` and `licenses` must pass after.

## 5. E2E selectors (client/apps/e2e)
Specs that use `.ProseMirror`, `.bn-editor`, `blocknote`, `data-doc-editor`, `.ticket-description-blocknote`, `tiptap`: `channel-ticket-ux`(8 hits), `pfi036-038`(7), `pfi081-doc-home`(6), `multi-user`(4), `fea218`(3), `pfi033-ticket-links`(3), and 1 each in `core-flows`, `fea178-187`, `fea193-198`, `pfi-r3-docs`, `pfi094-responsive`, `regressions`, `release-flows`; plus `support/*.ts` helpers. Replace with the shared Editor's `textarea[data-md-editor]` / role `textbox` and `.md-body` for reading. (Chat specs were already ported in ui-16.)

## 6. Server and database
Rust (server/crates), grouped:
- **Yjs collab**: `core/src/docs/collab/{mod,queue,room,store}.rs`, `core/src/docs/yjs.rs`, `core/src/docs/live.rs` (check), `http-api/src/collab_ws.rs`, `ws.rs` doc-collab parts, `lib.rs` `collab: Option<Arc<CollabHub>>` (two structs), `origin.rs` collab origin check, `apps/core-api/src/main.rs` hub start, `apps/admin-cli/src/main.rs` collab refs; `yrs` in `server/Cargo.toml` and `crates/core/Cargo.toml`; tests `tests/integration/api/collab.rs`, `doc_realtime.rs`; OpenAPI path `/v1/docs/{id}/collab`; config `PENFII_DOC_COLLAB_*` (about 9 vars) in `docs/configuration.md` and `core/src/config.rs`.
- **Doc JSON content**: `core/src/docs/content.rs` (JSON plain_text, block walkers; keep only what Markdown needs), `docs/materialize.rs` (Yjs -> JSON), `docs/recovery.rs`/`history.rs`/`home.rs` JSON parts, `core/src/knowledge.rs` rich-text validation, `search/docs.rs` JSON text extraction, `work/mirror.rs`, `work_history.rs::description_text`, `work/board.rs` text extraction.
- **MCP rich-text direction**: `mcp/src/doc_edit.rs` (block edits; the `doc_blocks_edit` tool and its schema and `tests/integration/mcp_doc_blocks.rs`), `doc_view.rs` (block view), `content_input.rs` rich-text input branch, `markdown.rs` rich-text<->Markdown direction, `domains/doc.rs` block parts, `automation/actions.rs` block use; `docs/mcp-tools.md`.
- **Core text conversion**: `core/src/markdown.rs` (`rich_text_from_plain`, `rich_text_from_markdown`: rich-text direction), `legacy_markdown.rs` (1,711 lines), `markdown_migration.rs` (keep until the DDL step, then delete with the `admin-cli migrate` subcommand after the last v0.5.4 upgrade window; this is the only upgrade path, so remove it LAST), `conversation/richtext.rs` validators and their callers in `conversation/messages.rs`, `drafts.rs` (still writes schema v1/jsonb: must write `{schemaVersion:2, body}` first).
- **Database** (new DDL at end of 0008, one section): drop `doc_collab_state`, `doc_collab_updates`; drop JSON columns and `*_schema_version` of `doc_pages.content`, `doc_versions.content`, `doc_templates.content`, `doc_comments.body`, `tickets.description`, `ticket_comments.body`, `messages.body`, `message_versions.body`, `draft`/`draft_conflicts.payload` (keep v2 envelope), `ticket_revisions.snapshot` only if no longer used for restore; make `*_md` NOT NULL; drop `penfii.backref_targets(jsonb)` function and the backfill that uses it (0008 lines ~493-521; replaced by `mdderive::backref_targets` in Rust); update `doc_versions_immutable()` trigger (it compares to_jsonb minus `content_md/content_hash/content_schema_version`); check indexes/FTS on the JSON columns.
- Env/docs: `PENFII_DOC_COLLAB_*`, `docs/operations.md`, `development.md`, `self-hosting.md`, `known-limitations.md`, `README.md`, `CHANGELOG.md` mentions of BlockNote/TipTap/Yjs/collab.

## 7. Checks that prove nothing still uses it
1. **Data**: on a restored v0.5.4 backup run `admin-cli migrate`, then SQL: for each of the 8 tables `SELECT count(*) WHERE <md col> IS NULL` = 0 (excluding purged); doc_versions `content_hash` verified; second `migrate` run changes 0 rows (idempotent). After DDL: `\d` shows none of the dropped columns/tables/functions; reindex (search) and backrefs rebuild give the same counts as before.
2. **Client**: `grep -rE "@blocknote|@tiptap|@mantine|prosemirror|y-prosemirror|y-protocols|from 'yjs'|\.bn-|ProseMirror|richtext/(RichTextEditor|adapter|editorExtensions)" client --include=*.ts --include=*.tsx --include=*.css --include=*.json -l` (excluding node_modules, dist, lockfile) returns nothing; `npm ls @blocknote/core @tiptap/core yjs prosemirror-view` shows empty; `npm run knip` clean (unused files/exports/dependencies); `npm run typecheck` whole repo (today it fails in docs/ and work/ until those areas migrate).
3. **Bundle**: `npm run build && npm run budget` OK; after numbers vs section 0 (expect: no `DocMentionMenu`/`MentionList`/`richtext` chunks, `native-*.js` gone or justified, `index.css` and `DocMentionMenu-*.css` smaller, 93 packages fewer in `npm ls --all`, node_modules smaller). Also remove the now-useless KEEP_OUT entries (`prosemirror`, `blocknote`) from `scripts/check-bundle-size.mjs` only when the packages are gone (they then guard against re-adding).
4. **Server**: `grep -rniE "yrs|collab|blocknote|rich_text|richtext|RichText|backref_targets\(" server crates apps tests --include=*.rs --include=*.toml` has no hit except Markdown-only names; `cargo tree -i yrs` fails (not in tree); `cargo udeps`/clippy clean; OpenAPI has no `/collab` path, no rich-text/`blocks` schemas; `make contract:types:check` clean; MCP tool catalog has no `doc_blocks_edit` and `tests/integration/capabilities.rs` updated.
5. **Runtime**: full `make e2e` (never partial) on the final commit; upgrade test from v0.5.4 (`tests/integration/upgrade/`) including backup/restore; `make ci` and `make ci-status` on the final commit.
6. **Operational**: config with leftover `PENFII_DOC_COLLAB_*` env still starts (ignored) or fails with a clear message: decide and document; WebSocket to `/v1/docs/{id}/collab` returns 404.

## 8. Risks / decisions for the lead
- Dropping JSON columns removes the rollback to v0.5.4 data: needs the owner's approval and a backup taken immediately before.
- Old API clients/MCP agents that still send rich-text bodies get a clear 4xx after step 5; decide whether a deprecation window is wanted.
- `richtext/` mixes legacy editor code with live renderer helpers (CodeBlockView, InternalLink, reference, env, highlight): move before deleting so the renderer does not lose them.
- Lines counts and hit counts above come from grep on dev 266dbdf; re-run the section 7 greps at the start of PFI-103 because G3 branches still change files.
