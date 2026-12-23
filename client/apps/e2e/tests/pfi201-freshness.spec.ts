import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { projectSocketReady, userSocketReady } from '../support/multiUser'
import { passTime, trackLiveSockets } from '../support/heartbeats'

// PFI-201: the app read the same data again on every screen, section and focus. Answers now stay current for a while.
// The requests are counted, and the cases that longer freshness could break are driven: a change made by the same person
// elsewhere, another person signing in in another tab, and a socket that went deaf without closing.

const tag = () => randomUUID().slice(0, 6)

function countReads(page: Page) {
  const reads = new Map<string, number>()
  page.on('request', (request) => {
    if (request.method() !== 'GET') return
    const path = new URL(request.url()).pathname
    reads.set(path, (reads.get(path) ?? 0) + 1)
  })
  return {
    of: (path: string | RegExp) => [...reads].reduce((sum, [read, count]) => sum + ((typeof path === 'string' ? read === path : path.test(read)) ? count : 0), 0),
    reset: () => reads.clear(),
  }
}

/** What coming back to the tab does, as far as the app can tell. */
async function focusTab(page: Page) {
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
  await page.waitForLoadState('networkidle')
}

const FAVORITES = /\/favorites$/
const shellReads = (reads: ReturnType<typeof countReads>) => ({ me: reads.of('/v1/me'), workspaces: reads.of('/v1/workspaces'), favorites: reads.of(FAVORITES) })

test('the profile is asked once per visit, reload and sign-in, and moving between sections reads no shell data again', async ({ page, allowProblem }) => {
  // A signed-out visit of a signed-in page is refused; that is what is being counted.
  allowProblem(/401 GET .*\/v1\/me/)
  allowProblem(/status of 401/)
  // Time stands still for the app, so nothing becomes old however slow this machine is.
  await page.clock.setFixedTime(new Date())
  const reads = countReads(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  expect(reads.of('/v1/me'), 'a signed-out visit').toBeLessThanOrEqual(1)

  reads.reset()
  const ready = userSocketReady(page)
  await page.getByLabel('Email').fill(accountA.email)
  await page.getByLabel('Password').fill(passwordFor(accountA.email))
  await page.getByRole('button', { name: 'Log in' }).click()
  await ready
  await page.waitForLoadState('networkidle')
  expect(reads.of('/v1/me'), 'from signing in to the first screen').toBeLessThanOrEqual(2)

  reads.reset()
  const reloaded = userSocketReady(page)
  await page.reload()
  await reloaded
  await page.waitForLoadState('networkidle')
  expect(reads.of('/v1/me'), 'a reload').toBeLessThanOrEqual(1)

  const rail = page.getByRole('navigation', { name: 'Workspace' })
  const visit = async (section: string) => {
    // The link's name goes on with its badge when something is unread.
    const link = rail.getByRole('link', { name: new RegExp(`^${section}`) })
    await link.click()
    await expect(link).toHaveAttribute('aria-current', 'page')
    await page.waitForLoadState('networkidle')
  }
  // Once through, so that what only one section shows (the favourites of the Docs list) has been read at all.
  for (const section of ['Inbox', 'Docs', 'Search', 'Home']) await visit(section)
  const again: Record<string, ReturnType<typeof shellReads>> = {}
  for (const section of ['Inbox', 'Docs', 'Search', 'Home']) {
    reads.reset()
    await visit(section)
    again[section] = shellReads(reads)
  }
  const none = { me: 0, workspaces: 0, favorites: 0 }
  expect(again).toEqual({ Inbox: none, Docs: none, Search: none, Home: none })
})

test('coming back to the tab reads the Board and the Docs tree only once they are minutes old', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA freshness ${tag()}`)
  await owner.createTicket(project.id, 'Stays current')
  await page.clock.install()
  await trackLiveSockets(page)
  await logIn(page, accountA.email)
  const reads = countReads(page)
  const board = `/v1/projects/${project.id}/board`
  const tree = `/v1/workspaces/${workspaceId}/docs/tree`

  for (const [path, url, shown] of [
    [board, `/w/${workspaceId}/projects/${project.id}/work`, page.getByRole('article').filter({ hasText: 'Stays current' }).first()],
    [tree, `/w/${workspaceId}/docs`, page.getByRole('heading', { name: 'Docs' }).first()],
  ] as const) {
    // The Board's screen has a socket of its own, and the read that follows its first frame is not one to count.
    const ready = Promise.all([userSocketReady(page), ...(path === board ? [projectSocketReady(page)] : [])])
    await page.goto(url)
    await ready
    await expect(shown).toBeVisible()
    await page.waitForLoadState('networkidle')

    reads.reset()
    await passTime(page, 40_000)
    const focused = page.waitForRequest((sent) => new URL(sent.url()).pathname === `/v1/workspaces/${workspaceId}/space`)
    await focusTab(page)
    await focused // Something older than the default time was read: the focus was noticed.
    expect(reads.of(path), `${path} after 40 s`).toBe(0)

    await passTime(page, 5 * 60_000)
    const again = page.waitForRequest((sent) => new URL(sent.url()).pathname === path)
    await focusTab(page)
    await again
  }
})

test('a channel read on another device loses its badge when the person comes back', async ({ page, browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const channel = await owner.createChannel(workspaceId, `qa-read-${tag()}`)
  const me = await owner.me()
  // A message of another person makes it unread.
  const otherContext = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const second = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const writer = await apiAs(otherContext.request, accountB.email)
    expect((await writer.me()).id).not.toBe(me.id)
    await owner.addChannelMember(channel.id, (await writer.me()).id)
    const sent = await otherContext.request.post(`/v1/conversations/${channel.conversationId}/messages`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { bodyMd: 'unread until it is read elsewhere', threadRootId: null, replyToId: null },
    })
    expect(sent.ok(), await sent.text()).toBe(true)

    await page.clock.install()
    await trackLiveSockets(page)
    await logIn(page, accountA.email)
    const ready = userSocketReady(page)
    await page.goto(`/w/${workspaceId}/chat`)
    await ready
    const row = page.getByRole('link', { name: new RegExp(channel.name) }).first()
    await expect(row.locator('.unread-count')).toHaveText('1')
    await page.waitForLoadState('networkidle')

    const elsewhere = await second.newPage()
    await logIn(elsewhere, accountA.email)
    const read = elsewhere.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/v1/conversations/${channel.conversationId}/read`)
    await elsewhere.goto(`/w/${workspaceId}/c/${channel.id}`)
    expect((await read).ok()).toBe(true)

    await passTime(page, 40_000)
    await focusTab(page)
    await expect(row.locator('.unread-count')).toHaveCount(0)
  } finally {
    await otherContext.close()
    await second.close()
  }
})

test('another person signing in in another tab leaves nothing of the earlier person on screen', async ({ page, context, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const secret = await owner.createChannel(workspaceId, `qa-private-${tag()}`, 'PRIVATE')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/chat`)
  await expect(page.getByRole('link', { name: new RegExp(secret.name) }).first()).toBeVisible()
  await page.waitForLoadState('networkidle')

  // The first person's session is gone without this tab knowing; the second signs in in another tab.
  await context.clearCookies()
  const tab = await context.newPage()
  await logIn(tab, accountB.email)

  await expect(page).not.toHaveURL(new RegExp(`/w/${workspaceId}/chat|/login`))
  await expect(page.locator('.product-shell, .mobile-shell').or(page.getByRole('heading', { name: /No workspaces yet|Waiting for an invitation/ }))).toBeVisible()
  await expect(page.getByText(secret.name)).toHaveCount(0)
})

test('a socket that went deaf without closing is made good when the person comes back', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA deaf ${tag()}`)
  const ticket = await owner.createTicket(project.id, 'Before the machine slept')
  let deaf = false
  await page.routeWebSocket(/\/v1\/ws\//, (socket) => {
    const server = socket.connectToServer()
    server.onMessage((message) => {
      if (!deaf) socket.send(message)
    })
  })
  await page.clock.install()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await expect(page.getByRole('article').filter({ hasText: 'Before the machine slept' }).first()).toBeVisible()
  await page.waitForLoadState('networkidle')

  deaf = true
  const changed = await request.patch(`/v1/tickets/${ticket.id}`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { expectedRevision: ticket.revisionNo, title: 'After the machine woke' },
  })
  expect(changed.ok(), await changed.text()).toBe(true)
  await page.clock.fastForward('05:01')
  await focusTab(page)
  await expect(page.getByRole('article').filter({ hasText: 'After the machine woke' }).first()).toBeVisible()
})
