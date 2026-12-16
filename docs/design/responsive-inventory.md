# PFI-088 #1, #7 — Route and permission inventory, entry and return (measured)

Status: measured in Chromium, Firefox and WebKit on a disposable E2E stack (branch `pfi7/chat-attachments`, December 2026) by
`client/apps/e2e/tests/pfi088-layout-inventory.spec.ts`. Every number below comes from that run. Rerun it with
`E2E_INVENTORY_OUT=<dir>` to get the JSON (one row per person × route × viewport) and update this file from that.
The contract is [responsive-contract.md](responsive-contract.md); this file is its measured inventory.

## How it was measured

- **Data.** An `e2e-pfi088-*` Project with 12 Tickets (one with a 170-character title), a Sprint and a Milestone; a Doc; a Channel
  with a thread root (a long unbroken URL) and a reply.
- **People.** Workspace owner (also Project admin); workspace member with a Project **editor** grant (`mu-member`); a member
  outside the Project with a **viewer** grant (`mu-outsider`).
- **Viewports.** The contract's §9 set: 320×640, 390×844, 768×1024, 1366×600, 1280×720, 1920×950, 2560×1440 and 3840×2160.
  For 200% zoom, a 1280×720 window at 200% is 640×360 CSS px at device scale 2. The owner was measured at every viewport; the
  editor and viewer at 320×640 and 1366×600.
- **Loading and resizing.** Each address was opened afresh at the first size of each shell: the phone shell up to 640 px, the
  desktop shell above. The other sizes of that shell were reached by resizing the window.
- **What each row records:**
  - sideways overflow of the page (`scrollWidth − innerWidth`);
  - whether the page itself scrolls vertically;
  - the elements that own a scroll (overflow auto/scroll with more content than room, wider/taller than 40 px);
  - the top and visible height of the work region (`.product-main` / `.mobile-main`);
  - sticky/fixed chrome of 24 px or more;
  - controls outside the window that no clipping ancestor holds, which are unreachable.

43 routes × (8 owner viewports + 1 zoom + 2 × 2 for the other people) = **559 measured rows**. The per-route numbers below are
Chromium's. Firefox and WebKit gave the same totals: 559 rows each, no sideways page, no page scroll and no cut-off control.

## Results that hold for every route

| Check | Result (559 rows) |
|---|---|
| Page scrolls sideways (contract §3: never, from 320 px) | **0 rows.** Asserted by the spec. |
| Page itself scrolls vertically (one scroll owner per region) | **0 rows** on a fresh load. See the resize note below. |
| Controls cut off outside the window | **0 rows** |
| Work region gets the whole window height on desktop | yes: `mainTop 0`, `mainHeight` = window height at 1366×600, 1280×720, 1920×950, 2560×1440 and 3840×2160; at 768×1024 the stacked shell gives 896–898 px |
| Phone shell top bar | 48 px at every phone size and at 200%. Work region at 320×640: **592 px**, or **535 px** on root screens with the tab bar. At 200% zoom: **312 / 255 px**. |
| Shell by width | phone shell at 320 and 390 and at 200% (640 CSS px); desktop shell from 768 |

**Resize finding (fixed in the spec's expectations, not a product change).** A settings address opened at 320 px and then widened
to 768 or 1366 measured, for one frame, the phone screen still mounted (`mainHeight 0`) and the page scrolling. That frame comes
before the lazily loaded desktop frame arrives. Once it is there (the test waits for `.product-shell` and for `.mobile-shell` to
leave), the settings modal is shown with no page scroll at 768×1024 and 1366×600. The test `a settings page follows the window
from phone to desktop size` asserts that end state.

**Sprint report finding (PFI-091 #1, fixed).** Added in December 2026 with a started Sprint of six Tickets, one with a
170-character title. Before the fix the whole Project region (`.project-page`) scrolled sideways on Planning and on the Sprint
report at every width up to 1366 px, in all three browsers (42 rows): 1360 px of content in 1042 px at 1366×600, 447 px in
320 px on a phone. The Sprint card, its Ticket list and the Work list are grids with one implicit `auto` column, which grows
to the rows' unwrapped width instead of letting the title's ellipsis work. They now have one `minmax(0, 1fr)` column
(`modules/work/work.css`). The spec now also fails when a screen's own region (`.page-scroll`) scrolls sideways, not only the
page.

That new check found one more (fixed): on a phone, **Search** scrolled sideways (645 px in 320 and 390, Chromium and WebKit)
when the workspace held a Project with a long name (the `layout-width` spec makes one). The Project filter is a `select`, as
wide as its longest option, and its label grew with it. The label now stays within the filter row and the select may shrink
(`shell/shell.css`, `.chip-row`). It first showed only when the `layout-width` spec ran earlier in the same stack; the
inventory now makes its own long-named Project, and with it the spec fails on the old rule by itself.

## Per-route inventory (owner)

Room = visible height of the work region in CSS px. Scroll owners: y = vertical, x = sideways (the page itself is never one).
Sticky = chrome that stays while the owner scrolls (px).

| Area | Route | 320×640 room · scroll · sticky | 1366×600 room · scroll · sticky | 1920×950 room · scroll · sticky | 200% (640×360) room · scroll |
|---|---|---|---|---|---|
| home | Home `/w/:w` | 535 · y `.home-page` | 600 · — | 950 · — | 255 · y `.home-page` |
| home | Inbox | 535 · — | 600 · — | 950 · — | 255 · y nav |
| home | Search `?q=` | 592 · y `.search-page` | 600 · y `.search-page` | 950 · y `.search-page` | 312 · y `.search-page` |
| home | My work | 592 · x `.view-controls` | 600 · — | 950 · — | 312 · — |
| home | Saved, Drafts | 592 · — | 600 · — | 950 · — | 312 · — |
| people | Directory | 535 · — | 600 · — | 950 · — | 255 · — |
| people | Members | 592 · y `.teams-page`, x `.tabs` | 600 · y `.teams-page` | 950 · y `.teams-page` | 312 · y `.teams-page` |
| people | Teams | 592 · y `.teams-page` | 600 · — | 950 · — | 312 · y `.teams-page` |
| chat | Chat home | 535 · y nav | 600 · — | 950 · — | 255 · y nav |
| chat | Channel | 592 · y `.scroller` | 600 · — | 950 · — | 312 · — |
| chat | Channel + thread `/t/:root` | 592 · y `.scroller` | 600 · y `.scroller` | 950 · — | 312 · — |
| chat | Channel settings `?settings=1` | 592 · y `.scroller` | 600 · — | 950 · — | 312 · — |
| chat | New DM | 592 · — | 600 · — | 950 · — | 312 · — |
| work | Projects | 535 · — | 600 · — | 950 · — | 255 · y nav |
| work | Project overview | 592 · y `.project-page`, x `.project-tabs` | 600 · y `.project-page` | 950 · y `.project-page` | 312 · y `.project-page` |
| work | Board `?layout=board` | 592 · y `.board-viewport`, x tabs | 600 · y `.board-viewport`, x `.view-bar-row` | 950 · y+x `.board-viewport` | 312 · — |
| work | Table `?layout=table` | 592 · y `.work-scroll`, x tabs | 600 · y `.work-scroll` · sticky header row 34 | 950 · — · sticky 34 | 312 · — |
| work | Board + ticket panel `?panel=ticket:` | 592 · y board + `.ticket-scroll` · panel head 104 + tabs 46 | 600 · y board + `.ticket-scroll` · tabs 46 | 950 · same · tabs 46 | 312 · panel head 65 + tabs 46 |
| work | Ticket page `/tickets/:key` | → redirects to `projects/:p?panel=ticket:<id>`, same as the row above | | | |
| work | Planning (with a started Sprint shown) | 592 · y `.project-page` | 600 · y `.project-page` | 950 · y `.project-page` | 312 · y `.project-page` |
| work | Sprint report (PFI-091 #1; on a phone `?sprintDetail=`) | 592 · y `.project-page` | 600 · y `.project-page` | 950 · y `.project-page` | 312 · y `.project-page` |
| work | Timeline | 592 · y `.project-page` | 600 · y `.project-page`, x `.table-scroll` + `.gantt-scroll` | 950 · same | 312 · y `.project-page` |
| work | Workflow | 592 · sticky head 182 | 600 · sticky head 62 | 950 · sticky head 62 | 312 · sticky head 108 |
| work | Project settings | 592 · y `.project-page` | 600 · y `.project-page` | 950 · y `.project-page`, x permissions table | 312 · y `.project-page` |
| work | Project chat `projects/:p/chat` | → redirects to `projects/:p/chat/:conv` · 592 · — | 600 · — | 950 · — | 312 · — |
| work | Automation | 592 · y `.settings-page` | 600 · — | 950 · — | 312 · y `.settings-page` |
| docs | Doc home | 535 · y `.page-scroll` | 600 · y `.page-scroll` | 950 · — | 255 · y |
| docs | Doc `?doc=` | 592 · y `.page-scroll` · topbar **182** | 600 · y · topbar 60 + aside | 950 · topbar 60 + aside | 312 · y · topbar **134** |
| docs | Doc editing `&edit=1` | 592 · y · topbar 79 | 600 · y · topbar 60 | 950 · topbar 60 | 312 · y |
| docs | New doc draft `?draft=1` | 592 · y · bar 60 | 600 · bar 60 | 950 · bar 60 | 312 · y · bar 60 |
| docs | Project docs | 592 · y `.project-page` | 600 · — | 950 · — | 312 · y `.project-page` |
| settings | Profile, account, notifications, appearance, apps | phone screen 535–592 · y page · action bar 65 (account, notifications) | modal 551 · y modal nav + page · action bar 65 | modal 799 · y page | 312 · y page · action bar 65 |
| admin | Members, audit | 592 · y `.page-scroll` | modal 551 · y nav + page, x `.admin-table-wrap` | modal 799 · y page, x table | 312 · y page |
| admin | Teams, invitations, integrations, ticket fields | 592 · — or y page | modal 551 · y modal nav | modal 799 · — or y page | 312 · — or y page |

Reading the table:

- **Scrolling stays inside the screen.** Every screen keeps scrolling in its own owner: `.page-scroll`, the board viewport, the
  message scroller, `.ticket-scroll`, or the table and gantt scrollers. Sideways scrolling is held by the toolbars (`.project-tabs`,
  `.view-bar-row`, `.view-controls`, `.tabs`), by wide tables (`.admin-table-wrap`, the permissions table, `.table-scroll`) and by
  the board, as the contract asks.
- **Low height (1366×600, 200%).** The sticky chrome that takes most of the height is:
  - the Workflow header: 182 px at 320, 108 px at 200%, 62 px on desktop;
  - the Doc topbar: 182 px at 320, 134 px at 200%;
  - the ticket panel head plus tabs: 150 px at 320, 111 px at 200%.

  At 200% the Doc and the Workflow keep 178–204 px of the 312 px for content. These are the candidates for PFI-092 and the
  Workflow ticket. Nothing is cut off.
- **Settings modal.** At 1366×600 the modal is 551 px tall, and its section nav scrolls on its own. From 1920×950 it is capped at
  799 px (the Dialog's large size).

## Permissions (editor and viewer, at 320×640 and 1366×600)

The editor's and the viewer's rows have the same overflow results as the owner's: no sideways page, no page scroll, nothing cut
off. They differ only in what is shown.

| Route | Workspace member, Project editor | Member outside the Project, Project viewer |
|---|---|---|
| Project overview, Project settings | no `.project-page` scroll: shorter page, no admin sections | same |
| Ticket page | only the ticket panel scrolls (no overview behind) | same |
| Board + ticket panel | same as the owner | toolbar scrolls sideways in `.board-toolbar` (read-only controls) instead of the board |
| Channel + thread (Channel the person did not join) | no message scroller: not a member, short preview | same |
| Admin sections (`settings/admin/*`) | opens the profile page (`.profile-page`) in the modal: no admin access | same |
| Settings modal nav | does not scroll: fewer sections (no Admin group) | same |

The middle columns are what was measured, a different scroll owner or none. The explanation after each colon is read from the
screen's code, not measured. What the person may see is decided by the server; these rows only record that each refusal or
reduced view fits the window the same way.

## Entry and return of route-states (#7), 1366×768

Each address was opened after `/inbox`, reloaded, closed with Escape, and then the browser's Back was used. The spec asserts the
first two columns: the state is shown on entry and after a reload.

| Route-state | Shown on entry / after reload | Address after reload | Escape | Address after Escape | Focus after Escape | Back after Escape |
|---|---|---|---|---|---|---|
| Ticket panel `work?layout=board&panel=ticket:<id>` | yes / yes | kept | closes | `work?layout=board` | body | reopens the panel (`&panel=` again) |
| Thread `c/:c/t/:root` | yes / yes | kept | stays (Escape is the composer's) | unchanged | reply composer | `/inbox` |
| Channel settings `c/:c?settings=1` | yes / yes | kept | closes | `c/:c` | message composer | reopens settings |
| Settings modal `settings/account` (opened directly) | yes / yes | kept | closes | workspace home `/w/:w` (nothing behind) | body | `/inbox` |
| Doc `docs?doc=<id>` | yes / yes | kept | no change | unchanged | body | `/inbox` |
| Doc editing `docs?doc=<id>&edit=1` | yes / yes | **`edit=1` is removed once the editor opens** (one-shot flag) | no change | unchanged | body | `/inbox` |
| New doc draft `docs?draft=1` | yes / yes | kept | no change (the draft asks before leaving) | unchanged | body | `/inbox` |
| Workflow `projects/:p/workflow` | yes / yes | kept | no change | unchanged | body | `/inbox` |
| Ticket page `tickets/:key` | yes / yes | **replaced by `projects/:p?panel=ticket:<id>`** | closes the panel | `projects/:p` | body | reopens the panel |

Contract read from the measurements:

1. **Route-states survive a reload.** Every route-state the address names is shown on a fresh load and after a reload. `edit=1`
   and `/tickets/:key` are entry addresses that resolve to a canonical one: reading, and `?panel=`.
2. **Overlays write their own address.** Escape closes overlays (ticket panel, channel settings, settings modal) by changing the
   address, so Back reopens them. Full screens (doc, draft, workflow, thread) do not react to Escape.
3. **Closing a settings modal opened directly leaves for the workspace home**, because nothing was behind it.
4. **Open item: focus after closing.** After closing the ticket panel, a directly opened settings modal or the ticket page, focus
   is on `body`, because no opener was in the page. The contract (§5) returns focus to the opener when there is one. For a direct
   entry, a sensible target would be the work region's heading. This is recorded for PFI-090/092, not changed here.
