import { randomUUID } from 'node:crypto'
import { request as playwright, type APIRequestContext, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, logIn, signedInContext } from '../support/api'

/*
 * PFI-272: a person's photo is shown where the person is, by one people list per page, and its address names a version.
 * The people here are made for the test, so no other spec finds a photo on an account it shares.
 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
const HEADERS = { 'x-penfii-client': '1' }
const ORIGIN = () => process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'

/** A signed-in request context of one person's own, for what a test does outside the screens. */
async function session(email: string): Promise<APIRequestContext> {
  const context = await playwright.newContext({ baseURL: ORIGIN(), ignoreHTTPSErrors: true })
  const signedIn = await context.post('/v1/session/login', { headers: HEADERS, data: { email, password: passwordFor(email) } })
  expect(signedIn.ok(), await signedIn.text()).toBe(true)
  return context
}

async function ok(context: APIRequestContext, method: 'post' | 'put', path: string, data: unknown, headers: Record<string, string> = {}) {
  const response = await context[method](path, { headers: { ...HEADERS, 'idempotency-key': randomUUID(), ...headers }, data: data as never })
  expect(response.ok(), `${method} ${path} -> ${response.status()} ${await response.text()}`).toBe(true)
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as { id: string }
}

/** The addresses of photos a page asked the server for. */
function photoRequests(page: Page): string[] {
  const asked: string[] = []
  page.on('request', (sent) => {
    const url = new URL(sent.url())
    if (/^\/v1\/users\/[^/]+\/avatar$/.test(url.pathname)) asked.push(url.pathname + url.search)
  })
  return asked
}

test('a photo is shown to another person in chat, the thread and the board, changes for its owner at once, and goes back to letters', async ({ page, request, browser, watchPage }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const anna = await owner.newPerson(workspaceId, 'anna', 'ADMIN')
  const ben = await owner.newPerson(workspaceId, 'ben', 'ADMIN')
  const asAnna = await session(anna.email)
  const annaId = ((await (await asAnna.get('/v1/me')).json()) as { id: string }).id
  const project = await owner.createProject(workspaceId, `e2e-face ${randomUUID().slice(0, 6)}`)
  const channel = await owner.createChannel(workspaceId, `e2e-face-${randomUUID().slice(0, 6)}`)
  await ok(asAnna, 'post', `/v1/channels/${channel.id}/join`, undefined)
  const root = await ok(asAnna, 'post', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: 'A message with a face' })
  // Both people take part in the Project: Anna is the assignee, Ben sees the board.
  const benId = await (async () => {
    const asBen = await session(ben.email)
    const me = (await (await asBen.get('/v1/me')).json()) as { id: string }
    await asBen.dispose()
    return me.id
  })()
  for (const id of [annaId, benId]) {
    const granted = await request.put(`/v1/projects/${project.id}/grants/${id}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { role: 'EDITOR' } })
    expect(granted.ok(), await granted.text()).toBe(true)
  }
  const ticket = await owner.createTicket(project.id, 'A ticket with a face')
  const assigned = await request.patch(`/v1/tickets/${ticket.id}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { expectedRevision: ticket.revisionNo, assigneeId: annaId } })
  expect(assigned.ok(), await assigned.text()).toBe(true)

  await logIn(page, anna.email)
  await page.goto(`/w/${workspaceId}/settings`)
  const upload = async () => {
    await page.locator('input[type="file"]').setInputFiles({ name: 'face.png', mimeType: 'image/png', buffer: PNG })
    await page.getByRole('button', { name: 'Use this photo' }).click()
  }
  const account = page.locator('.user-button img')
  await upload()
  await expect(account).toHaveAttribute('src', `/v1/users/${annaId}/avatar?v=1`)

  const other = await signedInContext(browser, ben.email, watchPage)
  const asked = photoRequests(other.page)
  const chat = `/w/${workspaceId}/c/${channel.conversationId}`
  const places = async (version: number) => {
    const photo = `img[src="/v1/users/${annaId}/avatar?v=${String(version)}"]`
    await expect(other.page.getByRole('article').locator(photo).first()).toBeVisible()
    await other.page.goto(`${chat}/t/${root.id}`)
    await expect(other.page.locator('.comment-origin-row').locator(photo)).toBeVisible()
    await other.page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    await expect(other.page.locator('.ticket-assignee').locator(photo).first()).toBeVisible()
  }
  await other.page.goto(chat)
  await places(1)
  // One person has a photo: one address is asked for, whatever the number of places that show it.
  expect([...new Set(asked)]).toEqual([`/v1/users/${annaId}/avatar?v=1`])

  await upload()
  // Anna's own button follows without a reload.
  await expect(account).toHaveAttribute('src', `/v1/users/${annaId}/avatar?v=2`)
  await other.page.goto(chat)
  await places(2)

  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(account).toHaveCount(0)
  await other.page.goto(chat)
  await expect(other.page.getByRole('article').getByText('A message with a face')).toBeVisible()
  await expect(other.page.getByRole('article').locator('.message-gutter .avatar')).toHaveText(/^E/)
  await expect(other.page.getByRole('article').locator('.message-gutter img')).toHaveCount(0)
  await other.context.close()
  await asAnna.dispose()
})

test('a photo kept by the browser is not given to the next account that shares no Workspace', async ({ page, request, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const anna = await owner.newPerson(workspaceId, 'anna')
  const ben = await owner.newPerson(workspaceId, 'ben')
  const gone = await owner.newPerson(workspaceId, 'gone')
  const asAnna = await session(anna.email)
  const annaId = ((await (await asAnna.get('/v1/me')).json()) as { id: string }).id
  const uploaded = await asAnna.put('/v1/me/avatar', { headers: { ...HEADERS, 'content-type': 'image/png' }, data: PNG })
  expect(uploaded.status()).toBe(204)
  const asGone = await session(gone.email)
  const goneId = ((await (await asGone.get('/v1/me')).json()) as { id: string }).id
  // Leaves the only Workspace: the account remains and shares none with Anna.
  const removed = await request.delete(`/v1/workspaces/${workspaceId}/members/${goneId}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() } })
  expect(removed.ok(), await removed.text()).toBe(true)

  const address = `/v1/users/${annaId}/avatar?v=1`
  const get = () => page.evaluate(async (url) => {
    const response = await fetch(url)
    await response.arrayBuffer()
    return { status: response.status }
  }, address)
  // Asks the browser's own cache and nothing else: the three engines report a cached read's size differently.
  const kept = () => page.evaluate(async (url) => fetch(url, { cache: 'only-if-cached', mode: 'same-origin' }).then((response) => response.status, () => null), address)

  await logIn(page, ben.email)
  expect((await get()).status).toBe(200)
  expect(await kept(), 'the browser kept the photo').toBe(200)
  // The open screen learns that its session ended, and the sign-in page asks whether there is one.
  allowProblem(/401 GET \S+\/v1\/|status of 401/)
  await page.evaluate(() => fetch('/v1/session/logout', { method: 'POST', headers: { 'x-penfii-client': '1' } }))
  await logIn(page, gone.email)
  allowProblem(/\/avatar|status of 404/)
  expect((await get()).status).toBe(404)
  await asAnna.dispose()
  await asGone.dispose()
})
