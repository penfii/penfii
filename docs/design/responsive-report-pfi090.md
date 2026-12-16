# PFI-090 #5 — Home, Messenger and global navigation: before/after and flows (measured)

Status: measured in Chromium, Firefox and WebKit on a disposable E2E stack (branch `pfi7/chat-attachments`, December 2026). The
flows are automated in `client/apps/e2e/tests/pfi090-flows.spec.ts`; the per-route layout numbers come from the PFI-088 inventory
([responsive-inventory.md](responsive-inventory.md), spec `pfi088-layout-inventory.spec.ts`). The contract is
[responsive-contract.md](responsive-contract.md).

## What changed (the "after")

The space-use change for these screens is 592265e (PFI-090, merged in round 7):

- **Home** lays its five sections (To do, Today, Recent docs, Recent chats and Recent projects) out as one fluid
  card grid: `repeat(auto-fit, minmax(min(22rem, 100%), 1fr))`, no media query. Before, it was two fixed columns from 961 px
  and one column below.
- **Chat lines** stop at the reading measure (`--measure-chat`, 56rem = 896 px) on screens wider than 640 px; the empty room
  is beside the block. Before, a message ran the whole width of the column.
- **The shell** is sized by the dynamic viewport height (`100dvh`), so the phone's browser bars do not hide the composer.

## Before/after numbers (owner, Chromium)

Measured by the test `Home sections and the chat line width at each size (owner)` in `pfi090-flows.spec.ts`. "Before" is the
same test with the rules before 592265e put back for one run (not committed). Home room = width of `.home-columns`; message =
width of a message row; px are CSS px.

| Size | Home before: columns · card width | Home after: columns · card width | Message before | Message after | Composer before → after |
|---|---|---|---|---|---|
| mobile 390×844 | 1 · 326 | 1 · 326 | 390 | 390 | 326 → 326 |
| narrow 768×1024 | 1 · 704 | 1 · 704 | 672 | 672 | 615 → 615 |
| low 1366×600 | 2 · 477 | 2 · 477 | **946** | **864** | 889 → 807 |
| wide 1920×950 | **2 · 754** | **4 · 365** | **1500** | **864** | 1443 → 807 |
| QHD 2560×1440 | **2 · 1074** | **5 · 415** | **2140** | **864** | 2083 → 807 |

- Home: at 1920 and 2560 the old grid left two cards of 754 and 1074 px with three rows of sections; now all sections fit in
  one or two rows, each card 365–477 px (a card is never narrower than 22rem = 352 px beside another).
- Chat: from 1366 px a line of text now stops at the measure (864 px row inside a 896 px block) instead of 946–2140 px.
- Phone and stacked sizes are unchanged, as intended.

The test asserts both rules (a card beside another is ≥ 352 px; while sections wrap, no card is wide enough for one more
column; a message is ≤ the measure). Each assertion was checked to fail on the old rules: with the whole old CSS the
message-width check fails at 1366×600; with only the old Home grid the column check fails at 1920×950.

Layout numbers per route (room, scroll owner, sticky chrome, no sideways page, no cut-off control) for Home, Inbox, Search,
Chat home, Channel, thread, Channel settings and New DM, for the owner at 8 sizes plus 200% zoom and for the editor and viewer,
are in [responsive-inventory.md](responsive-inventory.md#per-route-inventory-owner). This run of that spec passed in all
three browsers (0 sideways pages, 0 page scrolls on a fresh load, 0 cut-off controls). Its new check, that no screen's own
region scrolls sideways, found and fixed one Messenger-adjacent defect in this round: **Search** on a phone scrolled
sideways (645 px in 320) when a Project had a long name. See the inventory's Sprint report finding.

## Flows run (automated)

`pfi090-flows.spec.ts` runs each person at each size, in Chromium, Firefox and WebKit (36 runs, plus the measurement test
above in each browser):

| Size | Owner (workspace owner, Project admin) | Member (Project editor) | Member (Project viewer, outside the Project) |
|---|---|---|---|
| mobile 390×844 | pass | pass | pass |
| narrow 768×1024 | pass | pass | pass |
| low 1366×600 | pass | pass | pass |
| wide 1920×950 | pass | pass | pass |

**Unread state.** Half the runs start with an unread Inbox item (another person writes to them in a DM), the other half
with everything read, alternating so that every size and every person meets both. With an item, the Inbox link's name
carries the badge (`Inbox 1 unread`), so the links are found by where they go, not by their name.

Each run does, in order, and asserts after each step that the page does not scroll sideways:

1. **Home** — the shell (phone or desktop) and Home's sections are shown.
2. **Global navigation** — through Chat, Inbox, Projects, Docs and back Home with the tab bar (`Main menu`) on a phone and the
   rail (`Workspace`) on a desktop: each link is in the window, the address changes and the link is marked current.
3. **Search** — from the phone's top bar or the rail: the box is in the window, a word that only one message holds is typed and
   sent with Enter, the address carries `q=`, and the hit is shown.
4. **Open the hit** — the hit opens its channel (`/c/:conversation`) with the message shown.
5. **Join (per permission)** — the owner created the channel and sees no Join button; the two members are not in it yet and
   the Join button is in the window and works. Each run has its own public channel, because a public channel cannot be left.
6. **Type and send** — a message is typed into the composer, the Send button is in the window, the message appears and the
   composer is empty again.

Results: all 39 tests (12 runs and the measurement, in each of the three browsers) pass, in a run of 231 tests that also
holds the layout inventory, `screens`, `layout-width`, `pfi094-responsive` and `search-quality`.

**Roles.** The workspace has no guest role; the most limited person who can use Home, Messenger and navigation is a member with
a viewer grant outside the Project, which is the third column. What a viewer cannot do in a Project (edit Tickets) is not part
of these screens; it is covered by the PFI-088 permission rows and the Ticket specs.

## What stays manual

- **Real phones and tablets**: browser bars that change height while scrolling (`100dvh`), the on-screen keyboard covering the
  composer, safe areas. The E2E runs use desktop browsers at phone sizes.
- **Touch**: long press on a message, swipe, the pane resize handles by touch.
- **IME input** (Korean): composing a message with an input method and sending with Enter while composing.
- **Screen readers**: the E2E runs check names and roles, not what a screen reader announces.
- **Zoom by the browser's own control** and OS text size: the inventory measures 200% as 640×360 at device scale 2.
