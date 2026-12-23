import { randomUUID } from 'node:crypto'
import type { Page, WebSocketRoute } from '@playwright/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-212: whatever order frames, answers, losses and reconnects come in, a screen that stayed open ends as one that is
// loaded again. A teammate changes the Board, then the conversations, before, while and after the sockets are cut.

const HEADERS = { 'x-penfii-client': '1' }

/** What the Board shows: each card's column and text, in the order on screen. */
const shown = (page: Page) => page.locator('[data-ticket-id]').evaluateAll((cards) => cards.map((card) => ({
  id: card.getAttribute('data-ticket-id'),
  column: card.closest('section')?.getAttribute('aria-label') ?? '',
  text: (card as HTMLElement).innerText,
})))

test('a Board left open through a cut socket ends as a Board loaded again', async ({ page, request, playwright, baseURL, allowProblem }) => {
  // Firefox reports the Project socket, which this test cuts, as dropped.
  allowProblem(/^WebSocket error: \S+\/v1\/ws\/projects\/[\w-]+ \(CLOSE_ABNORMAL\)/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA same ${randomUUID().slice(0, 6)}`)
  const person = await owner.newPerson(workspaceId, 'same', 'ADMIN')
  const theirs = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true })
  expect((await theirs.post('/v1/session/login', { headers: HEADERS, data: { email: person.email, password: passwordFor(person.email) } })).ok()).toBe(true)
  const me = (await (await theirs.get('/v1/me', { headers: HEADERS })).json()) as { id: string }
  expect((await request.put(`/v1/projects/${project.id}/grants/${me.id}`, { headers: HEADERS, data: { role: 'ADMIN' } })).ok()).toBe(true)
  type Made = { id: string; revisionNo: number }
  const post = async (path: string, data: unknown = {}) => {
    const response = await theirs.post(path, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
    expect(response.ok(), `${path}: ${response.status()} ${await response.text()}`).toBe(true)
    return response
  }
  const create = async (title: string, more: object = {}) => (await (await post(`/v1/projects/${project.id}/tickets`, { title, ...more })).json()) as Made
  const rename = async (ticket: Made, title: string) => {
    const response = await theirs.patch(`/v1/tickets/${ticket.id}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { expectedRevision: ticket.revisionNo, title } })
    expect(response.ok(), await response.text()).toBe(true)
  }
  const states = (await owner.board(project.id)).columns
  const stateOf = (name: string) => states.find((column) => column.name === name)!.stateId
  const move = (ticket: Made, data: object) => post(`/v1/tickets/${ticket.id}/commands/move`, data)

  const cards: Made[] = []
  for (let n = 0; n < 40; n += 1) cards.push(await create(`card ${n}`))
  const parent = await create('parent', { hierarchyKind: 'TASK' })

  // The Project socket, which the test can cut: while cut, a new connection is closed at once.
  let cut = false
  let live: WebSocketRoute | null = null
  let ready = 0
  await page.routeWebSocket(new RegExp(`/v1/ws/projects/${project.id}`), (socket) => {
    if (cut) return void socket.close()
    live = socket
    const server = socket.connectToServer()
    server.onMessage((message) => {
      if (String(message).includes('project.ready')) ready += 1
      socket.send(message)
    })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await expect(page.locator('[data-ticket-id]')).toHaveCount(41)
  await expect.poll(() => ready).toBe(1)
  await page.waitForLoadState('networkidle')

  // Heard live.
  const fresh = await create('made while listening')
  await rename(cards[3]!, 'renamed while listening')
  await move(cards[5]!, { position: 'first' })
  await move(cards[7]!, { statusId: stateOf('In Progress'), expectedRevision: cards[7]!.revisionNo })
  await expect(page.locator(`[data-ticket-id="${fresh.id}"]`)).toBeVisible()

  // Not heard: the socket is gone.
  cut = true
  await live!.close()
  await create('a child made in the dark', { hierarchyKind: 'SUBTASK', parentId: parent.id })
  await create('made in the dark')
  await rename(cards[11]!, 'renamed in the dark')
  await move(cards[13]!, { position: 'first' })
  await move(cards[15]!, { statusId: stateOf('Done'), expectedRevision: cards[15]!.revisionNo })
  await post(`/v1/tickets/${cards[17]!.id}/commands/archive`)
  await post(`/v1/tickets/${cards[19]!.id}/dependencies`, { predecessorId: cards[21]!.id })
  cut = false
  await expect.poll(() => ready, { timeout: 30_000 }).toBe(2)

  // Heard again.
  await move(cards[23]!, { position: 'first' })
  await post(`/v1/tickets/${fresh.id}/commands/archive`)
  await rename(cards[25]!, 'the last change')
  await expect(page.locator(`[data-ticket-id="${cards[25]!.id}"]`)).toContainText('the last change')
  await expect(page.locator(`[data-ticket-id="${fresh.id}"]`)).toHaveCount(0)

  const order = async () => (await owner.board(project.id)).columns.flatMap((column) => column.tickets.map((ticket) => ticket.id))
  await expect.poll(async () => (await shown(page)).map((card) => card.id)).toEqual(await order())
  await page.waitForLoadState('networkidle')
  const stayed = await shown(page)
  await page.reload()
  await expect(page.locator('[data-ticket-id]')).toHaveCount(stayed.length)
  await page.waitForLoadState('networkidle')
  expect(await shown(page)).toEqual(stayed)
  await theirs.dispose()
})

/** The conversation rows of the side list, as they read. */
const rows = (page: Page) => page.locator('.channel-row, .conv-row').allInnerTexts()

test('a chat left open through cut sockets ends as one loaded again', async ({ page, request, playwright, baseURL, allowProblem }) => {
  // Firefox reports the sockets of the person and of the conversation, which this test cuts, as dropped.
  allowProblem(/^WebSocket error: \S+\/v1\/ws(\/user|\?conversationId=[\w-]+) \(CLOSE_ABNORMAL\)/)
  test.setTimeout(150_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'chat')
  const theirs = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true })
  expect((await theirs.post('/v1/session/login', { headers: HEADERS, data: { email: person.email, password: passwordFor(person.email) } })).ok()).toBe(true)
  const them = (await (await theirs.get('/v1/me', { headers: HEADERS })).json()) as { id: string }
  const me = await owner.me()
  const headers = () => ({ ...HEADERS, 'idempotency-key': randomUUID() })
  const open = await owner.createChannel(workspaceId, `e2e-open-${randomUUID().slice(0, 8)}`)
  const side = await owner.createChannel(workspaceId, `e2e-side-${randomUUID().slice(0, 8)}`)
  await owner.addChannelMember(open.id, them.id)
  await owner.addChannelMember(side.id, them.id)
  const made = await theirs.post(`/v1/workspaces/${workspaceId}/dms`, { headers: headers(), data: { userIds: [me.id, them.id] } })
  expect(made.ok(), await made.text()).toBe(true)
  const dm = ((await made.json()) as { id: string }).id
  const send = async (conversationId: string, bodyMd: string) => {
    const response = await theirs.post(`/v1/conversations/${conversationId}/messages`, { headers: headers(), data: { bodyMd, threadRootId: null, replyToId: null } })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { id: string }).id
  }
  const remove = async (messageId: string) => expect((await theirs.delete(`/v1/messages/${messageId}`, { headers: headers() })).ok()).toBe(true)
  await send(open.conversationId, 'open: before')
  await send(side.conversationId, 'side: before')
  await send(dm, 'direct: before')

  // The sockets of the person and of the conversation, which the test can cut: while cut, a new one is closed at once.
  let cut = false
  const live: WebSocketRoute[] = []
  let ready = 0
  await page.routeWebSocket(/\/v1\/ws(\/user|\?conversationId=)/, (socket) => {
    if (cut) return void socket.close()
    live.push(socket)
    const server = socket.connectToServer()
    server.onMessage((message) => {
      if (String(message).includes('user.ready')) ready += 1
      socket.send(message)
    })
  })
  await logIn(page, accountA.email)
  // The socket of the page signed in on is not the one to watch: count from the next one.
  await page.waitForLoadState('networkidle')
  ready = 0
  await page.goto(`/w/${workspaceId}/c/${open.conversationId}`)
  const message = (text: string) => page.getByRole('article').filter({ hasText: text })
  const badge = (name: string) => page.locator('.channel-row, .conv-row', { hasText: name }).first().locator('.unread-count')
  await expect(message('open: before')).toBeVisible()
  await expect.poll(() => ready).toBe(1)
  await page.waitForLoadState('networkidle')

  // Heard live.
  await send(side.conversationId, 'side: live')
  await send(dm, 'direct: live')
  await send(open.conversationId, 'open: live')
  await expect(badge(side.name)).toHaveText('2')
  await expect(message('open: live')).toBeVisible()

  // Not heard: the sockets are gone.
  cut = true
  for (const socket of live.splice(0)) await socket.close()
  await send(side.conversationId, 'side: in the dark')
  await send(dm, 'direct: kept')
  await remove(await send(dm, 'direct: taken back'))
  await send(open.conversationId, 'open: in the dark')
  await remove(await send(open.conversationId, 'open: taken back'))
  cut = false
  await expect.poll(() => ready, { timeout: 30_000 }).toBe(2)
  await expect(message('open: in the dark')).toBeVisible()

  // Heard again.
  await send(side.conversationId, 'side: last')
  await send(dm, 'direct: last')
  await send(open.conversationId, 'open: last')
  await expect(message('open: last')).toBeVisible()
  await expect(badge(side.name)).toHaveText('4')
  await expect(page.locator('.channel-row, .conv-row', { hasText: person.name })).toContainText('direct: last')

  // And what the person does here: marked unread from a message on.
  await message('open: in the dark').hover()
  await message('open: in the dark').getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Mark unread from here' }).click()
  await expect(badge(open.name)).toBeVisible()
  await page.waitForLoadState('networkidle')
  // A message under the pointer shows its actions, which are not what is compared.
  await page.mouse.move(0, 0)
  const messages = await page.getByRole('article').allInnerTexts()

  await page.getByRole('link', { name: /^Chat/ }).first().click()
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/chat$`))
  await expect(page).toHaveTitle(/– Chat –/)
  await page.waitForLoadState('networkidle')
  const stayed = { rows: await rows(page), title: await page.title() }
  await page.reload()
  await expect(badge(side.name)).toHaveText('4')
  await expect.poll(async () => ({ rows: await rows(page), title: await page.title() })).toEqual(stayed)
  await page.goto(`/w/${workspaceId}/c/${open.conversationId}`)
  await expect(message('open: last')).toBeVisible()
  await expect.poll(() => page.getByRole('article').allInnerTexts()).toEqual(messages)
  await theirs.dispose()
})
