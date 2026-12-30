import { randomUUID } from 'node:crypto'
import { request as playwrightRequest, type Page, type Request, type WebSocket } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn, call } from '../support/api'
import { projectSocketReady, userSocketReady } from '../support/multiUser'
import { pressInTicketFooter } from '../support/ticketFooter'

// A screen of a Project reads what it shows again once its own write is answered; the Project socket's frame of the same
// change used to make it read all of that a second time, cancelling the reads already on the wire (found with PFI-118).
// Now the write carries a mark (X-Penfii-Write-Id), the frame names it (writeId), and the tab that wrote leaves alone what
// it read after the answer. Each test saves with no navigation afterwards, then makes one change as somebody else (an
// unmarked write from the API): its frame must make the screen read once more, which also shows that every frame before
// it was handled. So the screen's query is read exactly twice (a Board once: the change made elsewhere brings its card,
// PFI-221; after a save of one Ticket's fields the card of that Ticket is read and not the Board, PFI-325), and nothing is
// cancelled. The marker is made once the page is quiet: a change by somebody else while the
// screen's own read is on the wire rightly reads it again.

const HEADERS = { 'x-penfii-client': '1' }

type Frame = { type?: string; writeId?: unknown; ticketRevisionNo?: unknown }

/**
 * Reads of one path and the requests that failed, counted from the save: from the first marked write (a request with
 * `X-Penfii-Write-Id`) after `start()`. What the page started before it (opening a screen, a panel that mounts late) is
 * not what the save caused. The Project socket's frames are kept from the moment it is called.
 */
function observe(page: Page, path: string) {
  const reads: string[] = []
  const failed: string[] = []
  const frames: Frame[] = []
  const open = new Set<Request>()
  const sinceSave = new WeakSet<Request>()
  let armed = false
  let saved = false
  page.on('request', (request) => {
    open.add(request)
    if (armed && request.method() !== 'GET' && request.headers()['x-penfii-write-id']) saved = true
    if (!saved) return
    sinceSave.add(request)
    if (request.method() === 'GET' && new URL(request.url()).pathname === path) reads.push(request.url())
  })
  page.on('requestfinished', (request) => { open.delete(request) })
  page.on('requestfailed', (request) => {
    open.delete(request)
    if (sinceSave.has(request)) failed.push(`${request.method()} ${new URL(request.url()).pathname} (${request.failure()?.errorText ?? ''})`)
  })
  page.on('websocket', (socket: WebSocket) => {
    if (!socket.url().includes('/v1/ws/projects/')) return
    socket.on('framereceived', (frame) => {
      try { frames.push(JSON.parse(String(frame.payload)) as Frame) } catch { /* not a frame of ours */ }
    })
  })
  return {
    reads,
    failed,
    frames,
    /** Nothing is on the wire (the page's own reads after opening, or after the last change, are over). */
    quiet: () => expect.poll(() => open.size, { message: 'no request on the wire' }).toBe(0),
    /**
     * The screen has read again after the answer and nothing is on the wire. Only then is a change made as somebody else: the
     * answer comes first, then a few milliseconds of the page's own code, then its reads. `quiet()` alone is true in that gap
     * (nothing is open yet), and a change sent in it has its frame arrive while the screen's reads are on the wire, which
     * rightly reads them again and cancels them (found in Firefox under load: `GET .../members (NS_BINDING_ABORTED)`).
     * Waiting for the first read to be seen, and for the page to have announced everything it started with it (a round trip to
     * the page is answered after the events before it), puts the order under the test's control.
     */
    settled: async () => {
      await expect.poll(() => reads.length, { message: "the screen's own read after the answer has started" }).toBeGreaterThan(0)
      await page.evaluate(() => undefined)
      await expect.poll(() => open.size, { message: 'no request on the wire' }).toBe(0)
    },
    /** The frame of this tab's own write came, with its mark. */
    echoed: (type: string) => expect.poll(() => frames.some((frame) => frame.type === type && typeof frame.writeId === 'string'), { message: `a ${type} frame with a writeId` }).toBe(true),
    /** From the next marked write on: what the save caused. */
    start: () => {
      reads.length = 0
      failed.length = 0
      armed = true
      saved = false
    },
  }
}

async function openQuietly(page: Page, url: string, watch: ReturnType<typeof observe>) {
  // Both sockets are ready before the save, so the echo of the save reaches this page.
  const ready = Promise.all([projectSocketReady(page), userSocketReady(page)])
  await page.goto(url)
  await ready
  await watch.quiet()
  watch.start()
}

test('a Sprint goal saved on the plan is read once after the answer, and its echo cancels nothing', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA echo plan ${randomUUID().slice(0, 6)}`)
  const sprint = await owner.createSprint(project.id, 'Sprint echo', '2026-12-14', '2026-12-25')
  await logIn(page, accountA.email)
  const watch = observe(page, `/v1/projects/${project.id}/planning`)
  await openQuietly(page, `/w/${workspaceId}/projects/${project.id}/planning`, watch)

  await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
  await page.locator('.short-markdown-field textarea.md-textarea').fill('Ship the beta')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Ship the beta')).toBeVisible()
  await watch.echoed('project.resync_required')
  await watch.settled()

  const plan = await call<{ sprints: Array<{ id: string; version: number }> }>(request, 'GET', `/v1/projects/${project.id}/planning`)
  const { version } = plan.sprints.find((one) => one.id === sprint.id)!
  await call(request, 'PATCH', `/v1/sprints/${sprint.id}`, { expectedVersion: version, name: 'Sprint renamed elsewhere' })
  await expect(page.getByText('Sprint renamed elsewhere')).toBeVisible()
  await watch.quiet()
  expect(watch.reads, "the screen's own read after the answer, and one for the change made elsewhere").toHaveLength(2)
  expect(watch.failed).toEqual([])
})

test('a Ticket archived from its panel reads the Board once, and its echo cancels nothing', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA echo archive ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'Kept for the record')
  await logIn(page, accountA.email)
  const watch = observe(page, `/v1/projects/${project.id}/board`)
  await openQuietly(page, `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`, watch)

  await pressInTicketFooter(page.getByRole('button', { name: 'Archive', exact: true }))
  const ask = page.getByRole('alertdialog').or(page.getByRole('dialog').filter({ hasText: 'Archive ticket' })).last()
  await ask.getByRole('button', { name: 'Archive' }).click()
  await expect(page.getByText('This ticket is archived. It is read-only until it is unarchived.')).toBeVisible()
  await watch.echoed('project.ticket.change')
  await watch.settled()

  await owner.createTicket(project.id, 'Made elsewhere')
  await expect(page.getByRole('article').filter({ hasText: 'Made elsewhere' })).toBeAttached()
  await watch.quiet()
  expect(watch.reads, "the screen's own read after the answer; the change made elsewhere brings its card").toHaveLength(1)
  expect(watch.failed).toEqual([])
})

test('a Mirror card moved on its Board reads the Board once, and its echo cancels nothing', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const source = await owner.createProject(workspaceId, `QA echo source ${tag}`)
  const target = await owner.createProject(workspaceId, `QA echo target ${tag}`)
  const ticket = await owner.createTicket(source.id, `Shared ${tag}`)
  const flow = await call<{ states: Array<{ id: string; name: string }> }>(request, 'GET', `/v1/projects/${target.id}/workflow`)
  await call(request, 'POST', `/v1/tickets/${ticket.id}/mirrors`, { projectId: target.id, statusId: flow.states.find((state) => state.name === 'Todo')!.id })
  await logIn(page, accountA.email)
  const watch = observe(page, `/v1/projects/${target.id}/board`)
  await openQuietly(page, `/w/${workspaceId}/projects/${target.id}/work`, watch)

  const card = page.getByRole('article', { name: `${ticket.key} (Mirror)` })
  await card.getByLabel('Move to column on this board').selectOption({ label: 'In Progress' })
  await expect(page.getByRole('region', { name: 'In Progress' }).getByRole('article', { name: `${ticket.key} (Mirror)` })).toBeVisible()
  await watch.echoed('project.resync_required')
  await watch.settled()

  // A Mirror placement takes a number of the Project's change feed and its resync frame names it (PFI-145), so the Ticket
  // change made next is the next number, not a hole: its Ticket and the lists are read, not the whole Project (its
  // workflow, labels and members). The marker is a Ticket made elsewhere.
  const whole: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && ['workflow', 'labels', 'members'].some((name) => path === `/v1/projects/${target.id}/${name}`)) whole.push(path)
  })
  await owner.createTicket(target.id, `Made elsewhere ${tag}`)
  await expect(page.getByRole('article').filter({ hasText: `Made elsewhere ${tag}` })).toBeAttached()
  await watch.quiet()
  expect(watch.reads, "the screen's own read after the answer; the change made elsewhere brings its card").toHaveLength(1)
  expect(whole, 'the Project is not read as a whole').toEqual([])
  expect(watch.failed).toEqual([])
})

/** The Tickets whose cards a read of `/board/cards` asked for. */
const askedCards = (url: string) => new URL(url).searchParams.get('ids')?.split(',')

test("a title saved in a Ticket's panel reads the Ticket and its card once, not the Board, and its echo cancels nothing", async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA echo title ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'Before')
  await logIn(page, accountA.email)
  const board = observe(page, `/v1/projects/${project.id}/board`)
  const cards = observe(page, `/v1/projects/${project.id}/board/cards`)
  const detail = observe(page, `/v1/tickets/${ticket.id}`)
  await openQuietly(page, `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`, cards)
  board.start()
  detail.start()

  const title = page.getByRole('textbox', { name: 'Title' })
  await title.fill('After')
  await title.press('Enter')
  await expect(page.getByRole('article').filter({ hasText: 'After' })).toBeAttached()
  await cards.echoed('project.ticket.change')
  await cards.settled()

  const elsewhere = await owner.createTicket(project.id, 'Made elsewhere')
  await expect(page.getByRole('article').filter({ hasText: 'Made elsewhere' })).toBeAttached()
  await cards.quiet()
  expect(cards.reads.map(askedCards), "the saved Ticket's card after the answer, and the card of the change made elsewhere").toEqual([[ticket.id], [elsewhere.id]])
  expect(board.reads, 'the Board is not read').toEqual([])
  expect(detail.reads, 'the Ticket: read once after the answer').toHaveLength(1)
  expect(cards.failed).toEqual([])
})

// The card is all that is read of the Board after a save, so what others changed meanwhile must come by their own frames,
// also when the answer with the card is older than their changes: of another Ticket, and of the very Ticket that was saved.
test('what others change while the card of a save is read reaches the Board', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA echo meanwhile ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'Before')
  await logIn(page, accountA.email)
  const path = `/v1/projects/${project.id}/board/cards`
  const board = observe(page, `/v1/projects/${project.id}/board`)
  let answered = () => {}
  let release = () => {}
  const held = new Promise<void>((resolve) => { answered = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  // The server answers the first read of cards at once; the page gets that answer only after the others' changes. It is asked
  // for unpacked: Firefox accepts zstd, which `route.fetch` does not unpack, and the page would be given bytes it cannot read
  // (and then rightly reads the whole Board).
  await page.route((url) => url.pathname === path, async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'accept-encoding': 'identity' } })
    expect((JSON.parse(await response.text()) as { cards: { id: string }[] }).cards.map((card) => card.id), 'the held answer is the card of the saved Ticket').toEqual([ticket.id])
    answered()
    await released
    await route.fulfill({ response })
  }, { times: 1 })
  await openQuietly(page, `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`, board)

  const title = page.getByRole('textbox', { name: 'Title' })
  await title.fill('Mine')
  await title.press('Enter')
  await held
  const { revisionNo } = await call<{ revisionNo: number }>(request, 'GET', `/v1/tickets/${ticket.id}`)
  await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: revisionNo, title: 'Changed meanwhile' })
  await owner.createTicket(project.id, 'Made meanwhile')
  await expect.poll(() => board.frames.filter((frame) => frame.type === 'project.ticket.change' && frame.writeId === undefined).length, { message: 'the frames of both changes' }).toBe(2)
  release()

  await expect(page.getByRole('article').filter({ hasText: 'Changed meanwhile' })).toBeAttached()
  await expect(page.getByRole('article').filter({ hasText: 'Made meanwhile' })).toBeAttached()
  await expect(page.getByRole('article')).toHaveCount(2)
  await expect(title).toHaveValue('Changed meanwhile')
  await board.quiet()
  expect(board.reads, 'the Board is not read').toEqual([])
  expect(board.failed).toEqual([])
})

test("a mark copied by another person does not hide their change from the tab that made it", async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA echo copied ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'Before')
  await logIn(page, accountA.email)
  const board = observe(page, `/v1/projects/${project.id}/board`)
  const cards = observe(page, `/v1/projects/${project.id}/board/cards`)
  let mark = ''
  page.on('request', (sent) => {
    if (sent.method() === 'PATCH' && sent.url().endsWith(`/v1/tickets/${ticket.id}`)) mark = sent.headers()['x-penfii-write-id'] ?? ''
  })
  await openQuietly(page, `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`, cards)
  board.start()

  // This tab saves; its own echo carries its mark.
  const title = page.getByRole('textbox', { name: 'Title' })
  await title.fill('Mine')
  await title.press('Enter')
  await expect(page.getByRole('article').filter({ hasText: 'Mine' })).toBeAttached()
  await cards.echoed('project.ticket.change')
  await cards.settled()
  expect(mark).toMatch(/^[0-9a-f-]{36}$/)

  // Another member of the Project (an Editor), in a session of their own, sends a change of the same Ticket with that
  // mark.
  const otherRequest = await playwrightRequest.newContext({ baseURL: test.info().project.use.baseURL, ignoreHTTPSErrors: test.info().project.use.ignoreHTTPSErrors })
  try {
    const other = await apiAs(otherRequest, accountB.email)
    const granted = await owner.request.put(`/v1/projects/${project.id}/grants/${(await other.me()).id}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { role: 'EDITOR' } })
    expect(granted.status(), await granted.text()).toBe(204)
    const current = await other.request.get(`/v1/tickets/${ticket.id}`, { headers: HEADERS })
    expect(current.status(), await current.text()).toBe(200)
    const { revisionNo } = (await current.json()) as { revisionNo: number }
    expect(revisionNo).toBe(2)
    const changed = await other.request.patch(`/v1/tickets/${ticket.id}`, {
      headers: { ...HEADERS, 'idempotency-key': randomUUID(), 'x-penfii-write-id': mark },
      data: { expectedRevision: revisionNo, title: 'Changed by somebody else' },
    })
    expect(changed.status(), await changed.text()).toBe(200)
  } finally {
    await otherRequest.dispose()
  }

  // Their frame reaches this tab without a mark, and this tab reads the change: the card and the open panel show it.
  await expect(page.getByRole('article').filter({ hasText: 'Changed by somebody else' })).toBeAttached()
  await expect(title).toHaveValue('Changed by somebody else')
  await cards.quiet()
  expect(cards.reads.map(askedCards), 'the card, once for each change').toEqual([[ticket.id], [ticket.id]])
  expect(board.reads, 'the Board is not read').toEqual([])
  const theirs = board.frames.filter((frame) => frame.type === 'project.ticket.change' && frame.ticketRevisionNo === 3)
  expect(theirs).toHaveLength(1)
  expect(theirs[0].writeId, 'another session is never shown this tab\'s mark').toBeUndefined()
})

// PFI-251: trash keeps the Ticket's revision. A tab that had saved the Ticket before took the frame of the trash for the
// echo of that save and dropped it, so the overview kept its old count until it was opened or focused again. The control
// trashes without a save, which was always read. The second tab shows the same counts from frames that are not its own.
for (const edited of [true, false]) {
  test(`the overview counts a Ticket out and back in without a reload, ${edited ? 'after a title save in the same tab' : 'with no save before it (control)'}`, async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const project = await owner.createProject(workspaceId, `QA echo counts ${randomUUID().slice(0, 6)}`)
    const ticket = await owner.createTicket(project.id, 'Before')
    await logIn(page, accountA.email)
    const overview = `/w/${workspaceId}/projects/${project.id}`
    // The count's own card: the status summary below has a value that reads "Tickets: 1".
    const count = (tab: Page) => tab.locator('article.metric').filter({ has: tab.getByText('Tickets', { exact: true }) }).locator('strong')
    const other = await page.context().newPage()
    const otherReady = projectSocketReady(other)
    await other.goto(overview)
    await otherReady
    const ready = projectSocketReady(page)
    await page.goto(`${overview}?panel=ticket:${ticket.id}`)
    await ready
    await expect(count(page)).toHaveText('1')
    // Gone if the document is loaded again.
    await page.evaluate(() => { (window as Window & { notReloaded?: true }).notReloaded = true })

    if (edited) {
      const title = page.getByRole('textbox', { name: 'Title' })
      const saved = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().endsWith(`/v1/tickets/${ticket.id}`))
      await title.fill('After')
      await title.press('Enter')
      expect((await saved).ok()).toBe(true)
    }
    await pressInTicketFooter(page.getByRole('button', { name: 'Move to trash' }))
    await page.getByRole('alertdialog').or(page.getByRole('dialog').filter({ hasText: 'Move to trash' })).last().getByRole('button', { name: 'Move to trash' }).click()
    await expect(count(page)).toHaveText('0')
    await expect(count(other)).toHaveText('0')

    // To the trash and back inside the app (history, not a load), and restored by this tab.
    const go = (path: string) => page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')) }, path)
    await go(`${overview}/settings`)
    await page.getByRole('region', { name: 'Ticket trash' }).getByRole('button', { name: `Restore ${ticket.key}` }).click()
    await expect(page.getByRole('region', { name: 'Ticket trash' })).toContainText('The trash is empty.')
    await go(overview)
    await expect(count(page)).toHaveText('1')
    await expect(count(other)).toHaveText('1')
    expect(await page.evaluate(() => (window as Window & { notReloaded?: true }).notReloaded)).toBe(true)
    await other.close()
  })
}
