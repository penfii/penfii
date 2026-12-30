import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn, call } from '../support/api'
import { mcpCall } from '../support/mcp'
import { acquireMcpGrant } from '../support/mcpGrant'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'
import { pressInTicketFooter } from '../support/ticketFooter'
import { withheldNotices } from '../support/sockets'

// PFI-250: the combinations of v0.7.2 that no single ticket's spec covers. The number in each title is the ticket's scenario.

/** A person whose socket fell silent notices after 35 s; a refused read and its repaint follow. */
const CAUGHT_UP = 45_000

/** What WebKit and Chromium print for a refused request without saying which: the response itself is named beside it. */
const REFUSED = /^console\.error: Failed to load resource: the server responded with a status of (404 \(Not Found\)|409 \(Conflict\))$/
const refused = (status: number, method: string, path: string) => new RegExp(`^${status} ${method} [^ ]*${path}$`)

/** A new person, and their id, asked on a sign-in of its own so that `request` stays the owner's. */
async function newMember(request: APIRequestContext, workspaceId: string, label: string) {
  const owner = await apiAs(request, accountA.email)
  const person = await owner.newPerson(workspaceId, label)
  const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const { id } = await (await apiAs(own, person.email)).me()
  await own.dispose()
  return { ...person, id }
}

async function signedInPage(browser: Browser, email: string, watchPage: (page: Page) => void) {
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const page = await context.newPage()
  watchPage(page)
  await logIn(page, email)
  return { context, page }
}

async function open(page: Page, url: string) {
  const ready = userSocketReady(page)
  await page.goto(url)
  await ready
}

/**
 * Sends the next `method` request for `path` to the server at once, and holds its answer until `deliver` is called: the
 * server has done the write, the page does not know yet.
 */
async function holdAnswer(page: Page, method: string, path: string) {
  let release: () => void = () => undefined
  let applied: () => void = () => undefined
  const released = new Promise<void>((resolve) => { release = resolve })
  const reached = new Promise<void>((resolve) => { applied = resolve })
  let held = false
  await page.route((url) => url.pathname === path, async (route) => {
    if (held || route.request().method() !== method) return route.fallback()
    held = true
    // Asked for unpacked: Firefox accepts zstd, which `route.fetch` does not unpack, so the page could not read the answer handed on.
    const response = await route.fetch({ headers: { ...route.request().headers(), 'accept-encoding': 'identity' } })
    applied()
    await released
    await route.fulfill({ response })
  })
  return {
    /** The server has answered. */
    reached,
    deliver: async () => {
      const delivered = page.waitForResponse((response) => new URL(response.url()).pathname === path && response.request().method() === method)
      release()
      await (await delivered).finished()
    },
  }
}

test('1: a settings save answered after the role is gone does not bring the settings back (role taken in the app with its notice withheld from this tab, standing in for `admin-cli`)', async ({ browser, request, watchPage }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await newMember(request, workspaceId, 'role')
  await call(request, 'PATCH', `/v1/workspaces/${workspaceId}/members/${person.id}`, { role: 'ADMIN' })
  type Settings = { version: number; groups: Array<{ key: string; fields: Array<{ key: string; visible: boolean }> }> }
  const settingsPath = `/v1/workspaces/${workspaceId}/ticket-field-settings`
  const original = await call<Settings>(request, 'GET', settingsPath)
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    watchPage(page)
    const notices = await withheldNotices(page)
    await logIn(page, person.email)
    await open(page, `/w/${workspaceId}/settings/admin/ticketFields`)
    const estimate = page.getByRole('checkbox', { name: 'Show Estimate' })
    // The Workspace is shared by the run: whatever it holds now, the change is its opposite.
    const before = await estimate.isChecked()
    await estimate.setChecked(!before)
    const save = await holdAnswer(page, 'PUT', `/v1/workspaces/${workspaceId}/ticket-field-settings`)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await save.reached

    notices.withhold()
    await call(request, 'PATCH', `/v1/workspaces/${workspaceId}/members/${person.id}`, { role: 'MEMBER' })
    await notices.beat()
    // The settings window drops what a member may not open, and shows their own first page.
    const settings = page.getByRole('dialog', { name: 'Settings' })
    const gone = async () => {
      await expect(settings.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible({ timeout: CAUGHT_UP })
      await expect(settings.getByRole('link', { name: 'Ticket fields' })).toHaveCount(0)
      await expect(estimate).toHaveCount(0)
    }
    await gone()
    await save.deliver()
    await gone()
  } finally {
    await context.close()
    // The setting goes back to what it was: other specs read it.
    const { version } = await call<Settings>(request, 'GET', settingsPath)
    await call(request, 'PUT', settingsPath, {
      expectedVersion: version,
      groups: original.groups.map((group) => ({ key: group.key, fields: group.fields.map(({ key, visible }) => ({ key, visible })) })),
    })
  }
})

/** A Project with a Sprint and a Ticket, and a person who edits it: their planning page and the Ticket open in two tabs. */
async function writing(browser: Browser, request: APIRequestContext, watchPage: (page: Page) => void, deaf: boolean) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `e2e-int-${tag}`)
  const sprintName = `e2e-sprint-${tag}`
  const sprint = await owner.createSprint(project.id, sprintName, '2026-12-01', '2026-12-14')
  const title = `e2e-ticket-${tag}`
  const ticket = await owner.createTicket(project.id, title)
  const person = await newMember(request, workspaceId, 'writer')
  // A Sprint goal is edited by who manages the Project.
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${person.id}`, { role: 'ADMIN' })

  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const planning = await context.newPage()
  const panel = await context.newPage()
  const notices: Array<Awaited<ReturnType<typeof withheldNotices>>> = []
  for (const page of [planning, panel]) {
    watchPage(page)
    if (deaf) {
      notices.push(await withheldNotices(page))
      await page.clock.install()
    }
  }
  await logIn(planning, person.email)
  await open(planning, `/w/${workspaceId}/projects/${project.id}/planning`)
  await open(panel, `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)

  const typed = { goal: `e2e goal ${tag}`, comment: `e2e comment ${tag}` }
  await planning.getByRole('button', { name: 'Edit goal', exact: true }).click()
  await planning.locator('.short-markdown-field textarea.md-textarea').fill(typed.goal)
  await panel.getByPlaceholder('Write a comment').fill(typed.comment)
  return { workspaceId, project, sprint, sprintName, ticket, title, person, context, planning, panel, notices, typed }
}

/** The reads and the live feed of a Project and Ticket the person was just taken out of are refused: that is what closes them. */
function allowRefusals(allowProblem: (pattern: RegExp) => void, { workspaceId, project, ticket }: { workspaceId: string; project: { id: string }; ticket: { id: string } }) {
  allowProblem(refused(404, 'GET', `/v1/workspaces/${workspaceId}/docs/tree\\?projectId=${project.id}`))
  allowProblem(refused(404, 'GET', `/v1/projects/${project.id}/(board|calendar|labels|members|pins|planning|ticket-types|views|workflow)`))
  allowProblem(refused(404, 'GET', `/v1/tickets/${ticket.id}(/(attachments|children|comments|dependencies|mirrors|watchers))?`))
  // The Project's feed is tried again while its screen is closing, and its lifecycle read is given up.
  // Each engine words the refused handshake its own way.
  const feed = `ws://[^ "']*/v1/ws/projects/${project.id}`
  const webkit = 'The server did not accept the WebSocket handshake\\.'
  allowProblem(new RegExp(`^console\\.error: WebSocket connection to '${feed}' failed: (.*Unexpected response code: 404|${webkit})`))
  allowProblem(new RegExp(`^WebSocket error: ${feed} \\((Error during WebSocket handshake: Unexpected response code: 404|Not Found: 404|CLOSE_ABNORMAL|${webkit})\\) at `))
  allowProblem(new RegExp(`^console\\.error: \\[JavaScript Error: "(Firefox can.t establish a connection to the server at|The connection to) ${feed}[. ]`))
  allowProblem(new RegExp(`^request failed: GET [^ ]*/v1/projects/${project.id}/(lifecycle|planning|pins|board) \\((net::ERR_ABORTED|NS_BINDING_ABORTED|Load request cancelled)\\)$`))
  allowProblem(REFUSED)
}

/** Nothing of the Project is left on either tab; what was typed and not saved is, read-only. */
async function expectClosed(on: Awaited<ReturnType<typeof writing>>) {
  await expect(on.planning.getByRole('heading', { name: 'Unsaved Sprint or Milestone text' })).toBeVisible({ timeout: CAUGHT_UP })
  await expect(on.planning.getByText(on.sprintName)).toHaveCount(0)
  await expect(on.panel.getByRole('heading', { name: 'Can\'t open this ticket.' })).toBeVisible({ timeout: CAUGHT_UP })
  await expect(on.panel.getByText(on.title)).toHaveCount(0)
  await expect(on.panel.locator('[data-state="access-ended"] textarea')).toHaveValue(on.typed.comment)
}

test('1: access removed in the app while a comment is typed and a goal save is on the way leaves only the typed comment, also after the answer arrives', async ({ browser, request, watchPage, allowProblem }) => {
  const on = await writing(browser, request, watchPage, false)
  allowRefusals(allowProblem, on)
  try {
    const save = await holdAnswer(on.planning, 'PATCH', `/v1/sprints/${on.sprint.id}`)
    await on.planning.getByRole('button', { name: 'Save', exact: true }).click()
    await save.reached

    await call(request, 'DELETE', `/v1/projects/${on.project.id}/grants/${on.person.id}`)
    await expectClosed(on)
    await save.deliver()
    // The goal is saved by then, so it is no longer unsaved text; the Project stays closed and the comment stays.
    await expect(on.planning.getByRole('heading', { name: 'Unsaved Sprint or Milestone text' })).toHaveCount(0, { timeout: CAUGHT_UP })
    await expect(on.planning.locator('[data-state="access-ended"] textarea')).toHaveCount(0)
    await expect(on.planning.getByText(on.sprintName)).toHaveCount(0)
    await expect(on.panel.locator('[data-state="access-ended"] textarea')).toHaveValue(on.typed.comment)
  } finally {
    await on.context.close()
  }
})

test('2: the same over sockets that died silently, and the current content once access is given again', async ({ browser, request, watchPage, allowProblem }) => {
  const on = await writing(browser, request, watchPage, true)
  allowRefusals(allowProblem, on)
  try {
    // Every socket open now delivers nothing and never says it closed; the ones opened next are whole.
    on.notices.forEach((notices) => notices.withhold())
    await call(request, 'DELETE', `/v1/projects/${on.project.id}/grants/${on.person.id}`)
    for (const page of [on.planning, on.panel]) {
      // Past the silence limit, then past the wait before the next connection.
      await page.clock.fastForward('00:40')
      await page.clock.runFor(10_000)
    }
    await expectClosed(on)
    // The goal was never sent: it is still there to copy.
    await expect(on.planning.locator('[data-state="access-ended"] textarea')).toHaveValue(on.typed.goal)

    const current = `e2e current goal ${randomUUID().slice(0, 6)}`
    await call(request, 'PATCH', `/v1/sprints/${on.sprint.id}`, { expectedVersion: on.sprint.version, goal: current })
    await call(request, 'PUT', `/v1/projects/${on.project.id}/grants/${on.person.id}`, { role: 'ADMIN' })
    for (const page of [on.planning, on.panel]) await page.clock.runFor(10_000)
    await expect(on.planning.getByText(current)).toBeVisible({ timeout: CAUGHT_UP })
    await expect(on.panel.getByRole('textbox', { name: 'Title' })).toHaveValue(on.title, { timeout: CAUGHT_UP })
  } finally {
    await on.context.close()
  }
})

test('3: a Ticket edited, trashed and restored is right in the overview, on a Board and in Saved, and the tab that did it reads each change once', async ({ page, request, watchPage }) => {
  test.setTimeout(180_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `e2e-life-${tag}`)
  const ticket = await owner.createTicket(project.id, `e2e-before-${tag}`)
  await call(request, 'PUT', `/v1/workspaces/${workspaceId}/favorites`, { kind: 'TICKET', targetId: ticket.id })
  const overview = `/w/${workspaceId}/projects/${project.id}`
  await logIn(page, accountA.email)
  const [board, saved] = [await page.context().newPage(), await page.context().newPage()]
  for (const other of [board, saved]) watchPage(other)
  await open(board, `${overview}/work`)
  await open(saved, `/w/${workspaceId}/saved`)
  await open(page, `${overview}?panel=ticket:${ticket.id}`)
  const count = page.locator('article.metric').filter({ has: page.locator('span', { hasText: /^Tickets$/ }) }).locator('strong')
  const card = (title: string) => board.getByRole('article').filter({ hasText: title })
  const favorite = (title: string | RegExp) => saved.getByRole('main').getByText(title)
  await expect(count).toHaveText('1')
  await expect(card(ticket.key)).toBeVisible()
  await expect(favorite(`e2e-before-${tag}`)).toBeVisible()
  // The panel's first read of the Ticket is not counted.
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue(`e2e-before-${tag}`)

  let reads: string[] = []
  page.on('request', (sent) => {
    const path = new URL(sent.url()).pathname
    if (sent.method() === 'GET' && (path === `/v1/projects/${project.id}/status-summary` || path === `/v1/tickets/${ticket.id}`)) reads.push(path)
  })
  /** No path was read a second time for the change since the last call. */
  const readOnce = () => {
    expect(reads.length, reads.join('\n')).toBe(new Set(reads).size)
    reads = []
  }
  // Inside the app, not a load: the answers held stay.
  const go = (path: string) => page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')) }, path)

  const after = `e2e-after-${tag}`
  const title = page.getByRole('textbox', { name: 'Title' })
  await title.fill(after)
  await title.press('Enter')
  await expect(card(after)).toBeVisible()
  // Saved hears nothing of a new title and shows the old one until it is read again; the trash and restore below read it.
  readOnce()

  await pressInTicketFooter(page.getByRole('button', { name: 'Move to trash' }))
  await page.getByRole('alertdialog').or(page.getByRole('dialog').filter({ hasText: 'Move to trash' })).last().getByRole('button', { name: 'Move to trash' }).click()
  await expect(count).toHaveText('0')
  await expect(card(after)).toHaveCount(0)
  // No notice tells Saved about a trashed Ticket: the version in a heartbeat does.
  await expect(favorite(new RegExp(`e2e-(before|after)-${tag}`))).toHaveCount(0, { timeout: CAUGHT_UP })
  readOnce()

  await go(`${overview}/settings`)
  await page.getByRole('region', { name: 'Ticket trash' }).getByRole('button', { name: `Restore ${ticket.key}` }).click()
  await expect(page.getByRole('region', { name: 'Ticket trash' })).toContainText('The trash is empty.')
  // The Board's tab has the card back: the feed's frame of the restore has been handled, here as there. A screen opened
  // between the write and its frame reads once more, which is not what is counted.
  await expect(card(after)).toBeVisible()
  await go(overview)
  await expect(count).toHaveText('1')
  await expect(favorite(after)).toBeVisible({ timeout: CAUGHT_UP })
  readOnce()
})

type Interval = { from: string; to: string }
type Calendar = { calendar: { definition: { week: Record<string, Interval[]> } } }

for (const ownerFirst of [true, false]) {
  test(`4: two people save a calendar and a Sprint goal, the ${ownerFirst ? 'owner' : 'other person'} first: what was saved and what the second typed both stay`, async ({ browser, page, request, watchPage, allowProblem }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const project = await owner.createProject(workspaceId, `e2e-two-${randomUUID().slice(0, 6)}`)
    const sprint = await owner.createSprint(project.id, 'e2e-two-sprint', '2026-12-01', '2026-12-14')
    // Each second save is refused on purpose.
    allowProblem(refused(409, 'PUT', `/v1/projects/${project.id}/calendar`))
    allowProblem(refused(409, 'PATCH', `/v1/sprints/${sprint.id}`))
    allowProblem(REFUSED)
    const person = await newMember(request, workspaceId, 'second')
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${person.id}`, { role: 'ADMIN' })
    await logIn(page, accountA.email)
    const other = await signedInPage(browser, person.email, watchPage)
    try {
      const [first, second] = ownerFirst ? [page, other.page] : [other.page, page]

      for (const who of [first, second]) await who.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
      await first.getByLabel('Mon From').fill('10:00')
      await second.getByLabel('Mon To').fill('17:00')
      await first.getByRole('button', { name: 'Create calendar' }).click()
      await expect(first.getByText('The calendar was saved.')).toBeVisible()
      // The form may have taken the new calendar in already, and the button its name with it.
      await second.getByRole('button', { name: /^(Create|Save) calendar$/ }).click()
      const calendar = second.locator('.calendar-settings')
      await expect(calendar.getByRole('alert')).toContainText('Someone else saved first')
      await expect(second.getByLabel('Mon To')).toHaveValue('17:00')
      await calendar.getByRole('button', { name: 'Apply my changes to the latest' }).click()
      await second.getByRole('button', { name: 'Save calendar' }).click()
      await expect(second.getByText('The calendar was saved.')).toBeVisible()
      const stored = await call<Calendar>(request, 'GET', `/v1/projects/${project.id}/calendar`)
      expect(stored.calendar.definition.week.mon).toEqual([{ from: '10:00', to: '17:00' }])

      const goals = ['e2e saved first', 'e2e typed second'] as const
      for (const [index, who] of [first, second].entries()) {
        await who.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
        await who.getByRole('button', { name: 'Edit goal', exact: true }).click()
        await who.locator('.short-markdown-field textarea.md-textarea').fill(goals[index]!)
      }
      await first.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(first.getByText(goals[0])).toBeVisible()
      await second.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(second.getByRole('alert').filter({ hasText: 'Someone else saved first' })).toBeVisible()
      await expect(second.locator('.short-markdown-field textarea.md-textarea')).toHaveValue(goals[1])
      const planning = await call<{ sprints: Array<{ id: string; goal: string | null }> }>(request, 'GET', `/v1/projects/${project.id}/planning`)
      expect(planning.sprints.find((entry) => entry.id === sprint.id)?.goal).toBe(goals[0])
    } finally {
      await other.context.close()
    }
  })
}

test('7: a person taken off a Doc stays off when another manager saves an old list in the app or over MCP, and their open page closes', async ({ browser, page, request, watchPage, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const first = await owner.me()
  const workspaceId = await owner.workspaceId()
  const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const second = await (await apiAs(own, accountB.email)).me()
  await own.dispose()
  const person = await newMember(request, workspaceId, 'reader')
  const title = `e2e-shared-${randomUUID().slice(0, 6)}`
  const participants = [{ userId: first.id, role: 'MANAGER' }, { userId: second.id, role: 'MANAGER' }, { userId: person.id, role: 'VIEWER' }]
  const doc = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title, visibility: 'RESTRICTED', participants })
  // The old list is refused, and so is the removed person's read of the Doc.
  allowProblem(refused(409, 'PUT', `/v1/docs/${doc.id}/access`))
  allowProblem(refused(404, 'GET', `/v1/docs/${doc.id}`))
  allowProblem(REFUSED)
  const url = `/w/${workspaceId}/docs?doc=${doc.id}`
  const grant = await acquireMcpGrant(browser, accountB.email)

  await logIn(page, accountA.email)
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const reader = await signedInPage(browser, person.email, watchPage)
  try {
    const manager = await context.newPage()
    watchPage(manager)
    const notices = await withheldNotices(manager)
    await logIn(manager, accountB.email)
    await open(page, url)
    await open(manager, url)
    await open(reader.page, url)
    await expect(reader.page.getByRole('main').getByText(title).first()).toBeVisible()

    const sharing = async (on: Page) => {
      await on.getByRole('button', { name: 'Sharing', exact: true }).click()
      const dialog = on.getByRole('dialog', { name: 'Document access' })
      await expect(dialog.getByLabel(`${person.name}: Role`)).toBeVisible()
      return dialog
    }
    const mine = await sharing(page)
    const theirs = await sharing(manager)
    // The second dialog hears nothing of the change, so what it sends is made from the old list.
    notices.withhold()
    await mine.getByRole('button', { name: `Delete: ${person.name}` }).click()
    await mine.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(mine).toBeHidden()
    await expect(reader.page.getByText('This page cannot be opened')).toBeVisible({ timeout: CAUGHT_UP })
    await expect(reader.page.getByText(title)).toHaveCount(0)

    await theirs.getByLabel(`${first.displayName}: Role`).selectOption('EDITOR')
    await theirs.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(theirs.getByText('Someone else changed the sharing. The latest settings are loaded; make your change again.')).toBeVisible()
    await expect(theirs.getByLabel(`${person.name}: Role`)).toHaveCount(0)

    if (grant) {
      const sent = await mcpCall(grant.token, 'e2e-v072', 'doc_set_participants', { docId: doc.id, participants })
      expect(sent.isError).toBe(true)
      expect(JSON.stringify(sent.structured)).toContain('version_conflict')
    } else {
      test.info().annotations.push({ type: 'not covered', description: 'no MCP grant on this stack: the old list was not sent over MCP' })
    }

    const left = await call<Array<{ userId: string }>>(request, 'GET', `/v1/docs/${doc.id}/participants`)
    expect(left.map((entry) => entry.userId).sort()).toEqual([first.id, second.id].sort())
    expect((await reader.page.request.get(`/v1/docs/${doc.id}`, { headers: { 'x-penfii-client': '1' } })).status()).toBe(404)
  } finally {
    await grant?.revoke()
    await reader.context.close()
    await context.close()
  }
})
