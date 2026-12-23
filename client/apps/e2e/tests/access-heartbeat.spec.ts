import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { projectSocketReady, userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'
import { withheldNotices } from '../support/withheldNotices'

// PFI-240: changes of access that send no notice reach an open tab with the user socket's heartbeat (every 15 s, the
// catch-up up to 5 s later), and a socket that stops delivering is replaced. Nothing is reloaded or focused.

const HEARTBEAT_AND_SPREAD = 40_000

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

const openReady = async (page: Page, url: string) => {
  const ready = userSocketReady(page)
  await page.goto(url)
  await ready
}

test('a favourited Ticket put into the trash by someone else leaves the open Saved page', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA heartbeat ${randomUUID().slice(0, 8)}`)
  const title = `qa-heartbeat-${randomUUID().slice(0, 8)}`
  const ticket = await owner.createTicket(project.id, title)
  await call(request, 'PUT', `/v1/workspaces/${workspaceId}/favorites`, { kind: 'TICKET', targetId: ticket.id })
  await logIn(page, accountA.email)
  await openReady(page, `/w/${workspaceId}/saved`)
  await expect(page.getByText(title).first()).toBeVisible()

  await call(request, 'POST', `/v1/tickets/${ticket.id}/commands/trash`, {})
  await expect(page.getByText(title)).toHaveCount(0, { timeout: HEARTBEAT_AND_SPREAD })
})

/** What WebKit and Chromium print for a refused read, without saying which: the response itself is named beside it. */
const REFUSED_404 = /^console\.error: Failed to load resource: the server responded with a status of 404 \(Not Found\)$/

test('an open Ticket put into the trash by someone else closes to the access-ended view', async ({ page, request, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA heartbeat ${randomUUID().slice(0, 8)}`)
  const title = `qa-heartbeat-${randomUUID().slice(0, 8)}`
  const ticket = await owner.createTicket(project.id, title)
  // The reads of the trashed Ticket are refused: that is what closes it.
  allowProblem(new RegExp(`^404 GET [^ ]*/v1/tickets/${ticket.id}(/(comments|watchers|children|mirrors|dependencies))?$`))
  allowProblem(REFUSED_404)
  // The panel that closes gives up what it was still reading, of the Ticket and of its Project.
  allowProblem(new RegExp(`^request failed: GET [^ ]*/v1/(tickets/${ticket.id}(/(comments|watchers|children|mirrors|dependencies|attachments))?|projects/${project.id}/(pins|calendar|board|planning)) \\((net::ERR_ABORTED|NS_BINDING_ABORTED|Load request cancelled)\\)$`))
  await logIn(page, accountA.email)
  // Over the Saved page, where no Project socket tells of the Ticket.
  await openReady(page, `/w/${workspaceId}/saved?panel=ticket:${ticket.id}`)
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue(title)

  await call(request, 'POST', `/v1/tickets/${ticket.id}/commands/trash`, {})
  await expect(page.getByText("Can't open this ticket")).toBeVisible({ timeout: HEARTBEAT_AND_SPREAD })
})

test('a user socket that stops delivering without closing is replaced', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  let connections = 0
  const deaf = new Set<number>()
  await page.routeWebSocket(/\/v1\/ws\/user/, (socket) => {
    connections += 1
    const connection = connections
    const server = socket.connectToServer()
    server.onMessage((message) => {
      if (!deaf.has(connection)) socket.send(message)
    })
  })
  await page.clock.install()
  await logIn(page, accountA.email)
  await openReady(page, `/w/${workspaceId}/saved`)
  // The page before the sign-in had a socket of its own: the ones there are now stop delivering.
  const open = connections
  for (let connection = 1; connection <= open; connection += 1) deaf.add(connection)
  // Twice the heartbeat and 5 s, then the first wait before trying again.
  await page.clock.fastForward('00:40')
  await page.clock.runFor(2_000)
  await expect.poll(() => connections).toBe(open + 1)
})

test('an open Board closes for a person whose right is taken with its notice withheld (as `admin-cli` sends none)', async ({ browser, request, watchPage, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA heartbeat ${randomUUID().slice(0, 8)}`)
  const title = `qa-heartbeat-${randomUUID().slice(0, 8)}`
  await owner.createTicket(project.id, title)
  // The read the lost right makes is refused, and given up as the Project's screen closes.
  const board = `[^ ]*/v1/projects/${project.id}/board`
  allowProblem(new RegExp(`^404 GET ${board}$`))
  allowProblem(new RegExp(`^request failed: GET ${board} \\((net::ERR_ABORTED|NS_BINDING_ABORTED|Load request cancelled)\\)$`))
  allowProblem(REFUSED_404)
  const person = await owner.newPerson(workspaceId, 'heartbeat')
  // Their id is asked on a sign-in of its own: one on `request` would replace the owner's.
  const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const personId = (await (await apiAs(own, person.email)).me()).id
  await own.dispose()
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    watchPage(page)
    const notices = await withheldNotices(page)
    await logIn(page, person.email)
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })
    // The Board is open once its Project's socket is: the notices are withheld from the sockets there are at that moment, and one
    // made after the right is gone is refused.
    const live = projectSocketReady(page)
    await openReady(page, `/w/${workspaceId}/projects/${project.id}/work`)
    await expect(page.getByRole('article').filter({ hasText: title })).toBeVisible()
    await live

    notices.withhold()
    await call(request, 'DELETE', `/v1/projects/${project.id}/grants/${personId}`)
    await notices.beat()
    await expect(page.getByText(title)).toHaveCount(0, { timeout: HEARTBEAT_AND_SPREAD })
  } finally {
    await context.close()
  }
})
