import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { APIRequestContext, Browser, Page, TestInfo } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-088 #1 and #7: the route and permission inventory of docs/design/responsive-inventory.md is measured here, not guessed.
// For every route, at the contract's test viewports and for three people (workspace owner and Project admin; workspace
// member with an editor grant; outsider with a viewer grant), it records the page's sideways overflow, which elements own
// the scrolling, the room the work region gets, the sticky chrome, and controls cut off by the window. The deep-link
// entry/return part opens each route-state from its address, reloads, closes it and goes back, and records what was shown.
// The measurements are written as JSON (E2E_INVENTORY_OUT, else the test's output folder) for the document; the contract's
// hard rule, no sideways page scroll at any width from 320 px, is asserted. Everything is made for the test (`e2e-pfi088-*`).
const member = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
const outsider = process.env.E2E_MU_OUTSIDER ?? 'mu-outsider@example.test'
const out = (info: TestInfo, name: string) => process.env.E2E_INVENTORY_OUT ? `${process.env.E2E_INVENTORY_OUT}/${name}` : info.outputPath(name)

type Fixture = { workspaceId: string; projectId: string; ticketId: string; ticketKey: string; docId: string; conversationId: string; rootId: string; reportSprint: string }
type Viewport = { name: string; width: number; height: number; scale?: number }

/** The contract's test viewports (§9). "200% zoom" is a 1280 × 720 window at 200 %: 640 × 360 CSS px at two device pixels. */
const VIEWPORTS: Viewport[] = [
  { name: 'phone-320', width: 320, height: 640 },
  { name: 'phone-390', width: 390, height: 844 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'laptop-low-1366x600', width: 1366, height: 600 },
  { name: 'hd-1280x720', width: 1280, height: 720 },
  { name: 'fhd-1920x950', width: 1920, height: 950 },
  { name: 'qhd-2560x1440', width: 2560, height: 1440 },
  { name: 'uhd-3840x2160', width: 3840, height: 2160 },
]
const ZOOM_200: Viewport = { name: 'zoom200-1280x720', width: 640, height: 360, scale: 2 }
/** The other people are measured where the layout changes most: the narrowest phone and the low laptop. */
const OTHER_VIEWPORTS = VIEWPORTS.filter((viewport) => viewport.name === 'phone-320' || viewport.name === 'laptop-low-1366x600')

/** A route's address, and what a person does there before it is read (only once the address is opened). */
type Route = { name: string; path: string; area: string; open?: (page: Page) => Promise<void> }

/**
 * PFI-091 #1: the Sprint report. On a desktop a started Sprint is shown with its tickets and report already; a phone keeps one
 * summary card per Sprint, and "Show tickets" opens the Sprint's own screen with the report.
 */
async function openSprintReport(page: Page, sprint: string) {
  // By its title: another Sprint's card names the active one in its hint.
  const card = page.locator('.sprint-card').filter({ has: page.getByText(sprint, { exact: true }) })
  if ((page.viewportSize()?.width ?? 0) <= 640) {
    await card.getByRole('button', { name: 'Show tickets' }).click()
    await expect(page).toHaveURL(/sprintDetail=/)
  } else {
    await expect(card.getByRole('button', { name: 'Hide tickets' })).toHaveAttribute('aria-expanded', 'true')
  }
  await expect(page.getByRole('region', { name: 'Sprint report' })).toBeVisible()
  await page.waitForLoadState('networkidle')
}

function routes(f: Fixture): Route[] {
  const w = `/w/${f.workspaceId}`
  const p = `${w}/projects/${f.projectId}`
  return [
    { area: 'home', name: 'Home', path: w },
    { area: 'home', name: 'Inbox', path: `${w}/inbox` },
    { area: 'home', name: 'Search', path: `${w}/search?q=e2e-pfi088` },
    { area: 'home', name: 'My work', path: `${w}/my-work` },
    { area: 'home', name: 'Saved (Later / Favorites)', path: `${w}/saved` },
    { area: 'home', name: 'Drafts', path: `${w}/drafts` },
    { area: 'people', name: 'Directory', path: `${w}/directory` },
    { area: 'people', name: 'Members', path: `${w}/directory/members` },
    { area: 'people', name: 'Teams', path: `${w}/directory/teams` },
    { area: 'chat', name: 'Chat home', path: `${w}/chat` },
    { area: 'chat', name: 'Channel', path: `${w}/c/${f.conversationId}` },
    { area: 'chat', name: 'Channel + thread', path: `${w}/c/${f.conversationId}/t/${f.rootId}` },
    { area: 'chat', name: 'Channel settings (?settings=1)', path: `${w}/c/${f.conversationId}?settings=1` },
    { area: 'chat', name: 'New DM', path: `${w}/dm/new` },
    { area: 'work', name: 'Projects', path: `${w}/projects` },
    { area: 'work', name: 'Project overview', path: p },
    { area: 'work', name: 'Board', path: `${p}/work?layout=board` },
    { area: 'work', name: 'Table', path: `${p}/work?layout=table` },
    { area: 'work', name: 'Board + ticket panel', path: `${p}/work?layout=board&panel=ticket:${f.ticketId}` },
    { area: 'work', name: 'Ticket page', path: `${w}/tickets/${f.ticketKey}` },
    { area: 'work', name: 'Planning (Sprints, Milestones, report)', path: `${p}/planning` },
    { area: 'work', name: 'Sprint report', path: `${p}/planning`, open: (page) => openSprintReport(page, f.reportSprint) },
    { area: 'work', name: 'Timeline', path: `${p}/timeline` },
    { area: 'work', name: 'Workflow', path: `${p}/workflow` },
    { area: 'work', name: 'Project settings', path: `${p}/settings` },
    { area: 'work', name: 'Project chat', path: `${p}/chat` },
    { area: 'work', name: 'Automation', path: `${w}/automation` },
    { area: 'docs', name: 'Doc home', path: `${w}/docs` },
    { area: 'docs', name: 'Doc', path: `${w}/docs?doc=${f.docId}` },
    { area: 'docs', name: 'Doc editing (?edit=1)', path: `${w}/docs?doc=${f.docId}&edit=1` },
    { area: 'docs', name: 'New doc draft (?draft=1)', path: `${w}/docs?draft=1` },
    { area: 'docs', name: 'Project docs', path: `${p}/docs` },
    { area: 'settings', name: 'Settings: profile', path: `${w}/settings` },
    { area: 'settings', name: 'Settings: account', path: `${w}/settings/account` },
    { area: 'settings', name: 'Settings: notifications', path: `${w}/settings/notifications` },
    { area: 'settings', name: 'Settings: appearance', path: `${w}/settings/appearance` },
    { area: 'settings', name: 'Settings: apps', path: `${w}/settings/apps` },
    { area: 'admin', name: 'Admin: members', path: `${w}/settings/admin/members` },
    { area: 'admin', name: 'Admin: teams', path: `${w}/settings/admin/teams` },
    { area: 'admin', name: 'Admin: invitations', path: `${w}/settings/admin/invitations` },
    { area: 'admin', name: 'Admin: integrations', path: `${w}/settings/admin/integrations` },
    { area: 'admin', name: 'Admin: audit', path: `${w}/settings/admin/audit` },
    { area: 'admin', name: 'Admin: ticket fields', path: `${w}/settings/admin/ticketFields` },
  ]
}

/** What one page looks like at one size: everything is read in the page, in CSS px. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const root = document.scrollingElement ?? document.documentElement
    const name = (element: Element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join('')}`
    const visible = (element: Element) => {
      const style = getComputedStyle(element)
      const box = element.getBoundingClientRect()
      return style.visibility !== 'hidden' && style.display !== 'none' && box.width > 0 && box.height > 0
    }
    const clips = (element: Element) => /(auto|scroll|hidden|clip)/.test(getComputedStyle(element).overflowX)
    const scrollOwners: Array<{ element: string; axis: string; client: number; content: number }> = []
    for (const element of document.querySelectorAll('body *')) {
      if (!visible(element)) continue
      const style = getComputedStyle(element)
      if (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1 && element.clientHeight > 40) {
        scrollOwners.push({ element: name(element), axis: 'y', client: element.clientHeight, content: element.scrollHeight })
      }
      if (/(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 40) {
        scrollOwners.push({ element: name(element), axis: 'x', client: element.clientWidth, content: element.scrollWidth })
      }
    }
    const sticky = [...document.querySelectorAll('body *')]
      .filter((element) => /(sticky|fixed)/.test(getComputedStyle(element).position) && visible(element))
      .map((element) => ({ element: name(element), height: Math.round(element.getBoundingClientRect().height) }))
      .filter((entry) => entry.height >= 24 && entry.height < vh)
      .sort((a, b) => b.height - a.height)
      .slice(0, 4)
    // A control outside the window that no sideways scroller holds cannot be reached.
    const cutOff: string[] = []
    for (const control of document.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')) {
      if (!visible(control)) continue
      const box = control.getBoundingClientRect()
      if (box.right <= vw + 1 && box.left >= -1) continue
      let held = false
      for (let up = control.parentElement; up && up !== document.body; up = up.parentElement) if (clips(up)) { held = true; break }
      if (!held) cutOff.push((control.getAttribute('aria-label') ?? control.textContent ?? name(control)).trim().slice(0, 40))
    }
    const main = document.querySelector('.product-main, .mobile-main, main')
    const box = main?.getBoundingClientRect()
    return {
      shell: document.querySelector('.mobile-shell') ? 'mobile' : document.querySelector('.product-shell') ? 'desktop' : 'none',
      pageOverflowX: Math.max(0, root.scrollWidth - vw),
      pageScrollsY: root.scrollHeight > vh + 1,
      mainTop: box ? Math.round(box.top) : null,
      mainHeight: box ? Math.round(Math.min(box.bottom, vh) - Math.max(box.top, 0)) : null,
      scrollOwners: scrollOwners.slice(0, 6),
      sticky,
      cutOff: cutOff.slice(0, 5),
      cutOffCount: cutOff.length,
    }
  })
}
type Measured = Awaited<ReturnType<typeof measure>>

/** Two frames and the fonts: the layout a person would see, before it is read. */
async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))))
}

async function setUp(request: APIRequestContext): Promise<Fixture> {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-pfi088-${tag}`)
  // A Project with a long name: filters that list Projects (Search's select) must not widen a screen with it.
  await api.createProject(workspaceId, `e2e-pfi088-${tag} ${'a long project name that keeps going '.repeat(3)}`)
  const tickets = []
  for (let i = 0; i < 12; i += 1) tickets.push(await api.createTicket(project.id, i === 0 ? `e2e-pfi088 ${'a long title that has to wrap somewhere '.repeat(4)}` : `e2e-pfi088 ticket ${String(i)}`))
  await api.createSprint(project.id, `e2e-pfi088 sprint ${tag}`, '2026-12-07', '2026-12-18')
  // A started Sprint with tickets in it, for its report (burndown, scope changes, figures).
  const reportSprint = `e2e-pfi088 report sprint ${tag}`
  const started = await api.createSprint(project.id, reportSprint, '2026-12-01', '2026-12-28')
  for (const ticket of tickets.slice(0, 6)) {
    const assigned = await request.post(`/v1/tickets/${ticket.id}/commands/assign-sprint`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { sprintId: started.id },
    })
    expect(assigned.status()).toBeLessThan(300)
  }
  await api.sprintCommand(started.id, 'start', started.version)
  await api.createMilestone(project.id, `e2e-pfi088 milestone ${tag}`)
  const doc = await api.createDoc(workspaceId, `e2e-pfi088 doc ${tag}`)
  const channel = await api.createChannel(workspaceId, `e2e-pfi088-${tag}`)
  const root = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: `e2e-pfi088 thread root ${'https://example.test/a/very/long/path/that/does/not/break '.repeat(2)}`, threadRootId: null, replyToId: null },
  })
  expect(root.status()).toBe(201)
  const rootId = ((await root.json()) as { id: string }).id
  const reply = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'e2e-pfi088 reply', threadRootId: rootId, replyToId: null },
  })
  expect(reply.status()).toBe(201)
  // The member edits the Project, the outsider only reads it.
  for (const [email, role] of [[member, 'EDITOR'], [outsider, 'VIEWER']] as const) {
    const id = (await (await apiAs(request, email)).me()).id
    await api.login(accountA.email)
    const grant = await request.put(`/v1/projects/${project.id}/grants/${id}`, { headers: { 'x-penfii-client': '1' }, data: { role } })
    expect(grant.ok()).toBe(true)
  }
  await api.login(accountA.email)
  return { workspaceId, projectId: project.id, ticketId: tickets[0].id, ticketKey: tickets[0].key, docId: doc.id, conversationId: channel.conversationId, rootId, reportSprint }
}

async function measureAll(page: Page, list: ReturnType<typeof routes>, viewports: Viewport[], who: string) {
  const rows: Array<{ who: string; route: string; area: string; path: string; viewport: string; url: string } & Measured> = []
  for (const route of list) {
    // The address is opened afresh at the first size of each shell (phone up to 640 px, desktop above); the other sizes of
    // that shell are reached by resizing the window, as a person does. Crossing from one shell to the other is its own test.
    let shell: 'phone' | 'desktop' | null = null
    for (const viewport of viewports) {
      const wanted = viewport.width <= 640 ? 'phone' : 'desktop'
      if (wanted !== shell) {
        shell = wanted
        // Leave the page before resizing: a resize across 640 px starts loading the other shell, and a navigation right after
        // would abort those imports half way (Firefox reports each one).
        await page.goto('about:blank')
        await page.setViewportSize({ width: viewport.width, height: viewport.height })
        await page.goto(route.path)
        await page.waitForLoadState('networkidle')
        await route.open?.(page)
      } else {
        await page.setViewportSize({ width: viewport.width, height: viewport.height })
      }
      await settle(page)
      rows.push({ who, route: route.name, area: route.area, path: route.path, viewport: viewport.name, url: new URL(page.url()).pathname + new URL(page.url()).search, ...(await measure(page)) })
    }
  }
  return rows
}

function assertNoSidewaysPage(rows: Array<{ route: string; viewport: string; who: string; pageOverflowX: number; scrollOwners: Array<{ element: string; axis: string }> }>) {
  const sideways = rows.filter((row) => row.pageOverflowX > 1).map((row) => `${row.who} · ${row.route} · ${row.viewport}: ${String(row.pageOverflowX)} px`)
  expect(sideways, 'pages that scroll sideways (contract §3: none at any width from 320 px)').toEqual([])
  // Nor does a screen's own region: only a wide element of its own (a table, a board, a tab row) may scroll sideways. The
  // region comes before everything inside it in document order, so the six owners that a row keeps hold it.
  const region = rows.filter((row) => row.scrollOwners.some((owner) => owner.axis === 'x' && owner.element.includes('.page-scroll'))).map((row) => `${row.who} · ${row.route} · ${row.viewport}`)
  expect(region, 'screen regions (.page-scroll) that scroll sideways').toEqual([])
}

test.describe.configure({ mode: 'serial' })
let fixture: Fixture

test.beforeAll(async ({ request }) => {
  fixture = await setUp(request)
})

// One test per area keeps each one's work (its routes × eight fresh loads) to what a test should hold.
for (const area of ['home', 'people', 'chat', 'work', 'docs', 'settings', 'admin']) {
  test(`layout of the ${area} routes for the workspace owner at every test viewport`, async ({ page }, info) => {
    await logIn(page, accountA.email)
    const rows = await measureAll(page, routes(fixture).filter((route) => route.area === area), VIEWPORTS, 'owner')
    writeFileSync(out(info, `inventory-owner-${area}.json`), JSON.stringify(rows, null, 1))
    assertNoSidewaysPage(rows)
  })
}

test('layout of every route at 200% zoom (1280 × 720 at two device pixels)', async ({ browser }, info) => {
  test.slow()
  const page = await zoomed(browser)
  await logIn(page, accountA.email)
  const rows = await measureAll(page, routes(fixture), [ZOOM_200], 'owner')
  writeFileSync(out(info, 'inventory-zoom200.json'), JSON.stringify(rows, null, 1))
  await page.context().close()
  assertNoSidewaysPage(rows)
})

async function zoomed(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: ZOOM_200.width, height: ZOOM_200.height }, deviceScaleFactor: ZOOM_200.scale })
  return context.newPage()
}

for (const [who, email] of [['member (Project editor)', member], ['outsider (Project viewer)', outsider]] as const) {
  test(`layout of every route for a workspace ${who}`, async ({ page }, info) => {
    test.slow()
    await logIn(page, email)
    const rows = await measureAll(page, routes(fixture), OTHER_VIEWPORTS, who)
    writeFileSync(out(info, `inventory-${who.split(' ')[0]}.json`), JSON.stringify(rows, null, 1))
    assertNoSidewaysPage(rows)
  })
}

/**
 * A window that grows from a phone to a desktop while a settings page is open: the shell has to change with it (the phone's
 * screen goes, the desktop's modal comes) and the page must not be left scrolling as a whole.
 */
test('a settings page follows the window from phone to desktop size', async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await logIn(page, accountA.email)
  const rows = []
  for (const path of [`/w/${fixture.workspaceId}/settings/account`, `/w/${fixture.workspaceId}/settings/admin/members`]) {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(path)
    await page.waitForLoadState('networkidle')
    // Every painted frame from here on is checked: none may show the app without a visible shell (the blank while the modal loads).
    await page.evaluate(() => {
      const probe = window as unknown as { blankFrames: number; framesSeen: number }
      probe.blankFrames = 0
      probe.framesSeen = 0
      const shown = (selector: string) => [...document.querySelectorAll(selector)].some((element) => element.getBoundingClientRect().height > 0)
      const tick = () => {
        probe.framesSeen += 1
        if (!shown('.product-shell') && !shown('.mobile-shell')) probe.blankFrames += 1
        if (probe.framesSeen < 600) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    for (const viewport of [{ width: 768, height: 1024 }, { width: 1366, height: 600 }]) {
      await page.setViewportSize(viewport)
      await expect(page.locator('.product-shell')).toBeVisible()
      await expect(page.locator('.mobile-shell')).toHaveCount(0)
      await settle(page)
      const blankFrames = await page.evaluate(() => (window as unknown as { blankFrames: number }).blankFrames)
      rows.push({ path: path.replace(fixture.workspaceId, ':w'), viewport: `${String(viewport.width)}x${String(viewport.height)}`, blankFrames, ...(await measure(page)) })
    }
  }
  writeFileSync(out(info, 'resize-settings.json'), JSON.stringify(rows, null, 1))
  expect(rows.filter((row) => row.pageScrollsY || !row.mainHeight || row.blankFrames > 0).map((row) => `${row.path} ${row.viewport}: ${String(row.blankFrames)} blank frames`)).toEqual([])
})

/** PFI-088 #7: each route-state opened from its address, reloaded, closed and gone back from; what was shown and where focus went. */
test('entry and return of route-states opened from their address', async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await logIn(page, accountA.email)
  const f = fixture
  const w = `/w/${f.workspaceId}`
  const cases: Array<{ name: string; path: string; shown: string; close: 'Escape' | { button: string } }> = [
    { name: 'Ticket panel (?panel=ticket:<id>)', path: `${w}/projects/${f.projectId}/work?layout=board&panel=ticket:${f.ticketId}`, shown: '.ticket-panel, [data-panel="ticket"], .detail-ticket .ticket-scroll', close: 'Escape' },
    { name: 'Thread (/c/<id>/t/<root>)', path: `${w}/c/${f.conversationId}/t/${f.rootId}`, shown: '.thread-column', close: 'Escape' },
    { name: 'Channel settings (?settings=1)', path: `${w}/c/${f.conversationId}?settings=1`, shown: '[role="dialog"], dialog[open]', close: 'Escape' },
    { name: 'Settings modal (/settings/account)', path: `${w}/settings/account`, shown: '[role="dialog"], dialog[open]', close: 'Escape' },
    { name: 'Doc (?doc=<id>)', path: `${w}/docs?doc=${f.docId}`, shown: '.doc-column, article', close: 'Escape' },
    { name: 'Doc editing (?doc=<id>&edit=1)', path: `${w}/docs?doc=${f.docId}&edit=1`, shown: '.md-editor', close: 'Escape' },
    { name: 'New doc draft (?draft=1)', path: `${w}/docs?draft=1`, shown: '.md-editor', close: 'Escape' },
    { name: 'Workflow editor', path: `${w}/projects/${f.projectId}/workflow`, shown: '.wfe-body, .wfe-tabs', close: 'Escape' },
    { name: 'Ticket page (/tickets/<key>)', path: `${w}/tickets/${f.ticketKey}`, shown: '.ticket-scroll, .ticket-page', close: 'Escape' },
  ]
  const at = () => { const url = new URL(page.url()); return url.pathname.replace(f.workspaceId, ':w').replace(f.projectId, ':p').replace(f.conversationId, ':c').replace(f.rootId, ':root').replace(f.ticketKey, ':key') + url.search.replace(f.ticketId, ':id').replace(f.docId, ':doc') }
  const focus = () => page.evaluate(() => { const a = document.activeElement; return a && a !== document.body ? `${a.tagName.toLowerCase()} ${(a.getAttribute('aria-label') ?? a.textContent ?? '').trim().slice(0, 30)}` : 'body' })
  const rows = []
  for (const entry of cases) {
    await page.goto(`${w}/inbox`)
    await page.waitForLoadState('networkidle')
    await page.goto(entry.path)
    await page.waitForLoadState('networkidle')
    const marker = page.locator(entry.shown).filter({ visible: true }).first()
    const shownOnEntry = await marker.isVisible()
    const entryUrl = at()
    await page.reload()
    await page.waitForLoadState('networkidle')
    const shownAfterReload = await marker.isVisible()
    const reloadUrl = at()
    await page.keyboard.press('Escape')
    await settle(page)
    const closeUrl = at()
    const shownAfterEscape = await marker.isVisible()
    const focusAfterClose = await focus()
    await page.goBack()
    await page.waitForLoadState('networkidle')
    const backUrl = at()
    rows.push({ case: entry.name, entryUrl, shownOnEntry, reloadUrl, shownAfterReload, closeUrl, shownAfterEscape, focusAfterClose, backUrl })
  }
  writeFileSync(out(info, 'entry-return.json'), JSON.stringify(rows, null, 1))
  // A route-state that is opened from its address shows what the address names, and still does after a reload.
  expect(rows.filter((row) => !row.shownOnEntry || !row.shownAfterReload).map((row) => row.case)).toEqual([])
  // An overlay that Escape closed leaves focus in the page (its work region's heading when nothing opened it), not on <body>.
  expect(rows.filter((row) => !row.shownAfterEscape && row.focusAfterClose === 'body').map((row) => row.case)).toEqual([])
})
