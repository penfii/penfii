# PFI-088 — Responsive layout contract (ui)

Status: v1, from a code inventory of `client/packages/client/src` at 334d5e3 and OpenPencil page 09 (text only, read once).
Not yet measured in a running browser: runtime measurements (heights, zoom, 320px) are done per screen in PFI-090/091/092 and
at PFI-094. Where this file says "verify", that is the open item.

Principles (PFI-087, confirmed, not re-litigated): fluid layout, container-driven components, user-resizable panels, content-driven
sizing. FHD/QHD/UHD/phone are test viewports, not breakpoints. No global scaling, no per-resolution pixels. A person may choose the interface text size, the content text size and a density (PFI-352, the rules below).
OS scale, browser zoom and user font size are respected: lengths that depend on text use `rem`/`ch`, not `px`. The page-09 mock-up is a
set of representative states, not a pixel spec.

## 1. What exists and works (keep)

| Area | Where | Behaviour to preserve |
|---|---|---|
| Tokens | `design/tokens.css` | gold/cream + dark theme, spacing 4–32, radius, `--rail 76px`, `--nav 248px`. Only additions. |
| Desktop shell | `shell/shell.css`, `WorkspaceShell.tsx`, `paneWidth.ts`, `usePaneWidth.ts` | grid rail / nav / main / detail; nav resizable (160–, stored `penfii.contextNavWidth`), thread (`penfii.threadWidth`; see Chat and thread widths below; closes below close-button floor), ticket panel (`penfii.ticketPanelWidth`, default 480). Stored wish is kept, shown width is clamped to the room, so shrinking/growing the window restores it. Nav auto-collapses when main < 720. Double press on a handle resets. Keyboard: arrows (Shift = larger). |
| Breakpoints (viewport) | `paneWidth.ts` | 640 phone (`useIsMobile`, `MobileShell`), 960 stacked shell, 1180 ticket panel becomes overlay. These three are shell-level facts (what chrome is shown); they stay. They are the *only* viewport breakpoints a screen may use. |
| Ticket panel | `work.css` | `container: ticket-panel / inline-size`; layout follows the panel's own width (≤400, ≤420, 421–719, ≥720 two-column). This is the reference pattern for container-driven screens. |
| Board | `work.css` | column width `clamp(300px, room/cols, 380px)`; board scrolls sideways in its own column, never squeezes columns. |
| Docs | `knowledge.css` | page column 88% of the room (≥32px/24px clear), full-width toggle; aside 280px, hidden ≤1100. Policy kept unless verified bad (page 09 says the same). |
| Dialogs/sheets | `design/ui.tsx` `Dialog`, `Sheet`, `sheet.css` | native `<dialog>`; ≤640 becomes bottom sheet or full-screen (`presentation`), sticky head/actions, 44px inputs, 16px font (no iOS zoom), scroll lock, system Back closes, focus returns to opener, `data-autofocus`. |
| Form field | `Field`, `.field`, `.dialog-actions` | wrapping action row, long values wrap in dialogs. |
| Mobile shell | `mobile/*` | root screens + tab bar, `--m-vh` visual-viewport height. |

## 2. Findings (improve)

Classified: **W** wasted space / unhelpful limit, **H** low-height risk, **N** narrow/zoom risk, **S** scroll-ownership, **C** inconsistency.

1. **H** `.product-shell { height: 100vh }` (desktop) vs `100dvh` (≤960). Use `100dvh` with `100vh` fallback. Also `.page { min-height: 100vh }`.
2. **C** Dialog is one fixed `width: min(460px, 100vw − 2rem)`. Wide content (workflow editor, automation editor, settings modal, impact review,
   webhook guide) has no size class, no height rule on desktop (≤640 only): a tall form can exceed the window with no sticky actions.
3. **C/W** Settings pages have fixed pixel grids: `.profile-layout minmax(0, 920px) 380px`, `.account-grid minmax(0,760px) minmax(0,748px)` collapsing at 1500px.
   On UHD the cards stay pinned left with empty space; on 1100–1500 the account page is one column although two would fit. Needs container-driven `fluid-grid` with a measured card min width (≈ 22rem), not 1100/1500 viewport breaks.
4. **C** Mixed `100vw`/`vw`/`vh` limits in popovers and panels (`pop-panel` 78vh, `project-switch` 60vh, `channel-settings-panel` 94vw, `db-record-panel`
   own resize with `--record-width`). Replace with `dvh`/container limits; `db-record-panel` should use the shared resizable-pane hook.
5. **S** Settings/admin pages scroll in `.page-scroll`; ticket panel scrolls in `.ticket-scroll`; docs scroll in the page; board scrolls in its own column;
   nested overlays (popover in dialog in panel) each lock differently (`useScrollLock` only for mobile `Dialog`). Contract §5.
6. **N** Several `@media (max-width: …)` rules (720, 1100, 1500, 860, 760) describe *component* needs using the viewport. They break when a thread/ticket panel
   takes half the window. Convert to container queries when the screen is refit (PFI-090/091/092), not all at once.
7. **W** `.search-launch max-width: 420px`, `.home-columns` fixed 2/3 columns, `.metric-row` fixed 3: fine for readable content but should flow
   with `fluid-grid` so a wide Home shows more sections instead of stretching three.
8. **C** Tap targets: 44px rule exists on phone only (`max-width:640` / `pointer: coarse` in places). Use `(pointer: coarse)` consistently.
9. **H** Mobile only has one `max-height: 760px` rule. Desktop has none: with a 600px-tall window the topbar + sticky heads + sticky dialog actions can consume the whole body.

Not changing (kept policy): the shell grid maths in `paneWidth.ts` (tested; user widths stored), doc 88% column, board column clamp, ticket-panel container thresholds.

## 3. Sizing vocabulary (the contract)

Every screen is built from these regions; each has one owner of scroll.

| Region | Width rule | Scroll owner |
|---|---|---|
| Shell chrome (rail, nav, detail) | fixed rail; nav and detail user-resizable between min and room-clamped max | their own body |
| Work region (page) | `minmax(0, 1fr)`; never wider than room, never forces page scroll | `.page-scroll` (one per page) |
| Reading column (prose, messages, docs default) | `max-width: var(--measure-prose)` (46rem ≈ 70ch), centred or start-aligned; docs keep 88% policy | page |
| Form column | `max-width: var(--measure-form)` (40rem); long forms use `form-grid` two-column when the *container* ≥ 2×`--cell-min` | page/dialog body |
| Wide content (tables, boards, code, editors, grids) | uses all room; scrolls inside its own container, not the page | the container |
| Card grid | `repeat(auto-fit, minmax(min(var(--cell-min, 16rem), 100%), 1fr))` — only real sections render; no empty placeholders | page |

Rules:
- **Size to content.** Choose min/max from the content (a field needs ~16rem, a property column ~17.5rem, a card ~16–22rem), in `rem`/`ch`.
- **Container first.** A component that can appear in different widths (card, form, list row, property panel) declares `container-type: inline-size` and adapts with `@container`. Viewport media queries are allowed only for shell chrome (640/960/1180), `pointer`/`hover`, and `max-height`.
- **Margins:** reading margin and work margin are intentional (do not fill them); empty space beside capped content is OK; empty space beside content that could use it (cards pinned left, three fixed columns) is a defect. Screen occupancy is not an acceptance criterion.
- **No horizontal page scroll** at any width ≥320 CSS px; long unbroken values wrap (`overflow-wrap: anywhere`) or scroll inside their container.
- **No px for text-bound widths; no `transform: scale`; no `zoom`.**

### Personal text size and density (PFI-352)

`design/display.ts` keeps three values in this browser (`penfii.display.ui`, `.content`, `.density`; device keys) and puts them on `<html>`.

- **Interface text size** is the root `font-size` only (13/14/16/18px of body text at a 16px browser default). Write text sizes in `rem`/`em`; a size of `.75rem` or less is `max(Xrem, min(today's px, 10px))`.
- **Content text size** is `--content-k`, multiplied once: `.md-body` for reading, `.md-textarea` for writing. A new place where content is read or written takes it; titles, rows, names, times and menus do not. On a touch screen an editor is never under 16px.
- **Density** is `--row-d` (-2/0/+3px), added to the block padding (and twice to the minimum height) of list, table, card, sidebar, property, message and menu rows. Do not scale `--space-*`.
- A touch target is `max(44px, 2.75rem)`; a field on a touch screen is `max(16px, 1rem)`.
- Code that measures text in pixels listens with `onDisplayChanged`. The rail is `max(76px, 6.9 × its label font)`; whether the sidebar folds still counts 76px, and a stored pane width is never rewritten.

## 4. Resizable panels and persistence

One generic mechanism, extracted from `usePaneWidth`/`ResizeHandle`, for any new panel (record panel, workflow side panel, inspector…):

- Hook `useResizableWidth({ name, min, max, fallback, room, onClose })` → `{ width, min, max, beginDrag, nudge, reset }` compatible with `ResizeHandle`'s `PaneControls`.
- The shell's nav, thread and Ticket panel use the same hook through `usePaneWidth` (PFI-089 #1), with what only they need: their existing key (`storageKey`), a room that may leave less than `min` (`narrowerThanMin`), the thread's fitted default (`fitDefault`) and `onUserResize`. A drag the browser ends (pointer cancelled, window left) keeps and stores the width shown, for every pane.
- **Stored value = the person's wish in CSS px under `penfii.pane.<name>` (number as string). Shown width = wish clamped to the room.** Never write the clamped value back; resizing the window restores the wish. Invalid/NaN/below-min → default. localStorage failure → in-memory.
- Existing keys are **not renamed or migrated**: `penfii.contextNavWidth`, `penfii.threadWidth`, `penfii.ticketPanelWidth` keep working; docs-record width is moved to the hook with its current value read once (regression test: a stored value from v0.5.4 yields the same width).
- Handle: `role="separator"`, `aria-valuemin/max/now`, focusable, ←/→ (Shift ×4), double press resets. Min is at least the close control (existing `CLOSE_FLOOR`); a panel dragged below the floor closes without storing.
- Collapsing: a panel the window cannot hold collapses before the work region drops under its comfort width (`CHAT_COMFORT` 720); below 960 panels are full-screen overlays with a Back button (`panel-back`), no handle.
- Per-person, per-device (localStorage), not per-workspace, not synced. Not in URL.
- Panels that appear beside the board/chat never squeeze the work region under `MAIN_VISIBLE_MIN` (320); the work region scrolls sideways instead.

## 5. Modals, sheets, nested overlays

`Dialog` gains `size` (default `sm`, so every existing dialog is unchanged):

| size | width | use |
|---|---|---|
| `sm` | `min(28.75rem, 100% − 2rem)` (= today's 460px) | confirm, short form |
| `md` | `min(40rem, …)` | normal form, picker, impact review |
| `lg` | `min(64rem, …)` | two-pane settings modal, webhook guide, wide editor with list+detail |
| `full` | whole viewport | editors that need it (workflow/automation editor is a full-area *screen*, not a dialog, per page 10) |

- Max height `calc(100dvh − 2rem)`; head and action row sticky, **only the body scrolls**. Works at 400px high (body may shrink to a few rows; head+actions never leave the screen).
- ≤640px: `sm`/`md`/`lg` become bottom sheet or full-screen exactly as today (`presentation`).
- Type guide: **popover** = menu/choice, anchored, closes on outside/Esc; **sheet** = short phone decision; **modal** = needs an answer, blocks page; **panel** = parallel work, resizable, keeps the page usable; **screen** = long editing flow with its own return point.
- Nesting: a dialog opened from a dialog/panel stacks (native top layer); Esc and system Back close **the innermost menu/IME first**, then the topmost dialog, then the panel; closing never closes the parent (existing `onClose` target check); focus returns to the opener; scroll lock is reference-counted and applies at every width (currently mobile-only — fix in PFI-089).
- Unsaved input: closing asks (existing `UnsavedBlocker`); failures keep input; submit buttons disable while busy (page-10 contract).
- Settings modal (PFI-082) is a `lg` dialog: category list + form; ≤640 (or container < 40rem): category list → form, Back returns to the list.

## 6. Forms and grids

- `Field` stays the unit (label, control, hint, error). New: `.form-grid` (`@container`): 1 column below `2 × --cell-min`, 2 columns above, full-width rows via `.span-all`. Labels above controls.
- Controls: min height 2.25rem; `(pointer: coarse)` 2.75rem; inputs 16px on coarse pointers. Number/date inputs `min-width: 0`.
- Long input/list: textareas grow to `max-height: 40dvh` then scroll; lists > ~8 rows get an internal scroll with sticky header; pickers have search above ~12 options.
- Tables: wrap in `.table-scroll` (`overflow-x:auto`), first column sticky when it is the identity; never widen the page.
- Fluid grid for cards (`fluid-grid`, `--cell-min`), dashboards show only sections the person has.
- Keyboard/touch/zoom: every control reachable by Tab in visual order, focus ring `--focus`; at 200% zoom (≈ 640 CSS px) and 320px width the layout reflows to one column with no clipped controls.

## 7. Primitives and tokens to add (names, paths, API)

New or changed — listed for CONTRACTS.md "UI primitives". All under `client/packages/client/src/design/` unless noted. Nothing replaces an existing component.

1. **Tokens** (`design/tokens.css`, additive):
   `--measure-prose: 46rem; --measure-form: 40rem; --cell-min: 16rem; --control-h: 2.25rem; --control-h-coarse: 2.75rem; --dialog-sm: 28.75rem; --dialog-md: 40rem; --dialog-lg: 64rem; --gutter: clamp(var(--space-3), 2cqi, var(--space-6)); --vh: 100dvh`.
2. **Layout classes** (`design/layout.css`, imported by `ui.tsx`):
   `.cq` (container inline-size), `.fluid-grid` (`--cell-min`), `.form-grid` + `.span-all`, `.measure-prose`, `.measure-form`, `.page-scroll-body` (single scroll owner, `min-height:0; overflow:auto`), `.table-scroll`, `.stack`/`.cluster` (gap via `--space-*`), `.sr-only`.
3. **`Dialog` `size?: 'sm' | 'md' | 'lg' | 'full'`** (`design/ui.tsx`, `system.css`): height rule, sticky head/actions on all widths, default `sm`. New optional `footer?: ReactNode` slot (sticky actions) alongside current `.dialog-actions` children usage.
4. **`useResizableWidth(options)`** (`shell/useResizableWidth.ts`; `usePaneWidth` becomes a thin caller, behaviour/tests unchanged) and existing `ResizeHandle` reused. **`ResizablePanel`** (`design/ResizablePanel.tsx`): `{ name, min, max?, fallback, side: 'right'|'left', onClose?, children }` — renders handle, overlay below 960, back button, persistence per §4.
5. **`useElementWidth(ref)`** (`design/useElementWidth.ts`) → `number`, ResizeObserver; for the rare logic that cannot be CSS (e.g. choose list vs. master-detail). Prefer `@container`.
6. **`design/layout.ts`**: `MOBILE_MAX_WIDTH`(640), `STACKED_MAX_WIDTH`(960), `OVERLAY_MAX_WIDTH`(1180) re-exported from one place (values unchanged; existing tests that assert the CSS/TS match keep passing).
7. **`useScrollLock`** (existing, `sheetBehavior.ts`): reference-counted, usable at any width.
8. **`SettingsModal` + category registry** (PFI-082, `shell/settings/`): see ui-1 report; arrives after the foundations.

## 8. Per-screen needs (refit tickets)

- **PFI-090 Home / messenger / global nav**: Home sections → `fluid-grid` (show only real sections; 3 columns only because the room allows); messenger keeps message measure (`--measure-prose`) with the thread resizable; thread/compose reflow by the column's width; nav collapse unchanged; `100dvh`; search launch width by container.
- **PFI-091 Project / work / plan**: board/ticket-panel thresholds kept; project settings cards `fluid-grid` (replace `column-count` + 1100 break); plan/timeline/table scroll inside their container; record panel (docs DB) onto `ResizablePanel`; popovers use `dvh` and container-aware max sizes; low-height check for ticket head + tabs.
- **PFI-092 Docs / settings / admin**: shell-level only for docs (knowledge agent owns doc home, info panel, tree); settings pages (profile/account/notifications/appearance/apps) move to `fluid-grid`/`form-grid` and become categories of the settings modal; admin tables `.table-scroll`; `WorkspaceAdmin` sections as modal categories where the registry says.
- **New screens by other agents** (workflow editor, automation editor/list, doc home, ticket Copy/Move/Mirror dialogs, webhook guide): wide editors are full-area screens in the work region with sticky header/actions; dialogs use `Dialog size`; lists/cards use `fluid-grid`; panels use `ResizablePanel`; no new viewport breakpoints; Esc/IME/focus/return rules of §5 and page 10.

## Chat and thread widths (PFI-280)

- Message rows, date lines, bars, composer and header use the whole column (`--space-6` each side; phones keep their own spacing). Only running text in a message (paragraphs, lists, quotes, headings) stops at `--measure-chat` less the row's spacing and avatar.
- From 961px, a thread with no stored width is `max(280, min(floor(W/2), W - 640))`, W being the window without the rail, the sidebar and the Ticket panel (`defaultThreadWidth`). Below W = 920 the thread stays 280 and the main column narrows; nothing scrolls sideways.
- A width the person set wins, is shown at 280 at least (the stored value is kept) and keeps the main column at 640 by scrolling the conversation sideways. A stored 420 means "not set".
- The sidebar steps aside as before; an unset thread counts as at most 420 (`countedThreadWidth`).
- The handle takes Left/Right (Shift: larger step) and Home/End; a second press resets. At 960px and below the thread lies over the chat (640px and below: a screen of its own), as before.

## 9. Verification matrix

Test viewports (CSS px; record real browser height and zoom): 320×640, 390×844 (phone), 768×1024, 1366×600 (low-height laptop), 1280×720, FHD 1920×1080 (browser ≈ 1920×950), QHD 2560×1440, UHD 3840×2160 (CSS, at 100% and 150%), 200% zoom at 1280. For each: no page-level horizontal scroll; every action reachable (sticky head/actions visible); each region has one scroll owner; resizing a panel survives reload; window shrink/grow restores wish; thread/ticket open with nav collapsed; dark theme; keyboard-only path; touch (`pointer: coarse`) targets ≥ 44px; nested overlay Esc/Back order; PFI-029 regression (FHD, low-height access to composer/ticket actions).
Automated: unit tests for `useResizableWidth` (stored wish, clamp, reset, close floor, invalid storage), `Dialog size` classes + sticky/scroll structure, `layout.ts` equality with CSS media (existing test pattern `useIsMobile.test`), component tests for each refit; Playwright `viewport` projects for 320/1366×600/UHD in the e2e at integration.

## 10. Compatibility with existing user settings

- localStorage keys `penfii.contextNavWidth`, `penfii.threadWidth`, `penfii.ticketPanelWidth`, `penfii.docGroups.collapsed.*`, theme, display prefs, last view: unchanged semantics. New keys only under `penfii.pane.*`.
- Stored widths smaller than `min` or non-numeric fall back to defaults (existing `readStoredWidth`); widths larger than the room are shown clamped and restored later.
- No server-side layout settings. No new global scale.

## 11. Decisions for the lead

- Breakpoints 640/960/1180 stay shell-only. If you want Home/Work to change in ways that need other thresholds, they must be container queries.
- `Dialog.size` default `sm` keeps all current dialogs pixel-identical; wide modals opt in.
- Scroll lock becoming width-independent is a behaviour change (desktop modal no longer lets the page scroll behind). I consider it a fix; tell me if not.
