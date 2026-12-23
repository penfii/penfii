import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA, passwordFor } from '../support/accounts'
import { Api, apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-221: a teammate's change of a few Tickets reaches an open Board as their cards; the Board is not read again.

const HEADERS = { 'x-penfii-client': '1' }

/** The cards on screen, column by column, as the titles they show. */
const onScreen = (page: Page) => page.locator('[data-ticket-id]').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-ticket-id')))

test('a teammate’s changes reach the open Board card by card', async ({ page, request, playwright, baseURL }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA cards ${randomUUID().slice(0, 6)}`)
  const person = await owner.newPerson(workspaceId, 'cards', 'ADMIN')
  const theirs = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true })
  const teammate = new Api(theirs)
  expect((await theirs.post('/v1/session/login', { headers: HEADERS, data: { email: person.email, password: passwordFor(person.email) } })).ok()).toBe(true)
  const me = await teammate.me()
  expect((await request.put(`/v1/projects/${project.id}/grants/${me.id}`, { headers: HEADERS, data: { role: 'EDITOR' } })).ok()).toBe(true)

  const first = await owner.createTicket(project.id, 'first card')
  const second = await owner.createTicket(project.id, 'second card')
  const third = await owner.createTicket(project.id, 'third card')
  const columns = (await owner.board(project.id)).columns
  const done = columns.find((column) => column.name === 'Done')!.stateId

  await logIn(page, accountA.email)
  const ready = new Promise<void>((resolve) => page.on('websocket', (socket) => {
    if (socket.url().includes(`/ws/projects/${project.id}`)) socket.on('framereceived', (frame) => { if (String(frame.payload).includes('project.ready')) resolve() })
  }))
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await ready
  await expect(page.locator('[data-ticket-id]')).toHaveCount(3)
  await page.waitForLoadState('networkidle')

  const reads = { board: 0, cards: 0 }
  page.on('request', (sent) => {
    const path = new URL(sent.url()).pathname
    if (path === `/v1/projects/${project.id}/board`) reads.board += 1
    if (path === `/v1/projects/${project.id}/board/cards`) reads.cards += 1
  })
  /** The screen shows what a read of the whole Board holds, in its order. */
  const matches = async () => {
    const board = await owner.board(project.id)
    const expected = board.columns.flatMap((column) => column.tickets.map((ticket) => ticket.id))
    await expect.poll(() => onScreen(page)).toEqual(expected)
    for (const ticket of board.columns.flatMap((column) => column.tickets)) await expect(page.locator(`[data-ticket-id="${ticket.id}"]`)).toContainText(ticket.title)
  }

  const created = await teammate.createTicket(project.id, 'made by a teammate')
  await expect(page.locator(`[data-ticket-id="${created.id}"]`)).toBeVisible()
  await matches()

  expect((await theirs.patch(`/v1/tickets/${second.id}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { expectedRevision: second.revisionNo, title: 'renamed card' } })).ok()).toBe(true)
  await expect(page.locator(`[data-ticket-id="${second.id}"]`)).toContainText('renamed card')
  await matches()

  await teammate.moveTicket(first.id, done, first.revisionNo)
  await matches()

  // A reorder keeps the revision: only the place says anything changed.
  expect((await theirs.post(`/v1/tickets/${third.id}/commands/move`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { position: 'first' } })).ok()).toBe(true)
  await matches()

  // Archiving is the admin's; this session of theirs is not the browser's either.
  expect((await request.post(`/v1/tickets/${created.id}/commands/archive`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: {} })).ok()).toBe(true)
  await expect(page.locator(`[data-ticket-id="${created.id}"]`)).toHaveCount(0)
  await matches()

  expect(reads.board).toBe(0)
  expect(reads.cards).toBeGreaterThanOrEqual(5)
  await theirs.dispose()
})
