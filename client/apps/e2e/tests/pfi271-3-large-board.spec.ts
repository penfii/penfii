import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call, deviceOf } from '../support/api'
import { CUT_SOCKET, cuttableSockets } from '../support/sockets'

// PFI-271 scenario 3 (PFI-228 + 272 + 267): a large Project with 30 assignees with photos. The Board keeps to
// its node budget and asks for no more photos than there are people; what was drawn further and what was selected stay
// over a disconnect in which another person changed a Ticket, and the screen then matches the API.
// The suite makes 600 Tickets; E2E_LARGE_BOARD_TICKETS=3000 is the size of the scenario, for a run by hand.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
const PEOPLE = 30
const TICKETS = Number(process.env.E2E_LARGE_BOARD_TICKETS || 600)
/** The count as the screen writes it. */
const ALL = TICKETS.toLocaleString('en-US')

/** `count` calls, as many at once as the server lets one person have at work. */
async function eight<T>(count: number, make: (at: number) => Promise<T>): Promise<T[]> {
  const made: T[] = []
  for (let from = 0; from < count; from += 8) made.push(...await Promise.all(Array.from({ length: Math.min(8, count - from) }, (_, n) => make(from + n))))
  return made
}

test('a large Board with photos keeps its length and selection over a reconnect', async ({ context, page, request, allowProblem }) => {
  test.setTimeout(240_000)
  allowProblem(CUT_SOCKET)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `e2e-large-board ${randomUUID().slice(0, 6)}`)
  const people: string[] = []
  for (let at = 0; at < PEOPLE; at++) {
    const person = await owner.newPerson(workspaceId, `photo${at}`)
    const theirs = await deviceOf(person.email)
    const { id } = await call<{ id: string }>(theirs, 'GET', '/v1/me')
    const uploaded = await theirs.put('/v1/me/avatar', { headers: { 'x-penfii-client': '1', 'content-type': 'image/png' }, data: PNG })
    expect(uploaded.status()).toBe(204)
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${id}`, { role: 'EDITOR' })
    await theirs.dispose()
    people.push(id)
  }
  await eight(TICKETS, (at) => call(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `Card ${at + 1}`, hierarchyKind: 'TASK', assigneeId: people[at % PEOPLE] }))

  const sockets = await cuttableSockets(context)
  const photos: string[] = []
  page.on('request', (sent) => { if (/^\/v1\/users\/[^/]+\/avatar$/.test(new URL(sent.url()).pathname)) photos.push(sent.url()) })
  await logIn(page, accountA.email)
  const work = `/w/${workspaceId}/projects/${project.id}/work`
  const pill = page.locator('.connection-pill')
  const cards = page.locator('.ticket-card')
  const drawnCards = () => cards.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-ticket-id')!))

  await page.goto(work)
  await expect(cards).toHaveCount(50)
  await expect(cards.first().locator('.ticket-assignee img')).toBeVisible()
  expect(await page.evaluate(() => document.getElementsByTagName('*').length)).toBeLessThan(6_000)
  // The end of the list draws more when it comes into view; a click on its button would be a second step.
  const more = page.locator('.cap-more').first()
  await more.scrollIntoViewIfNeeded()
  await expect.poll(() => cards.count()).toBeGreaterThanOrEqual(100)
  const length = await cards.count()
  expect(photos.length).toBeGreaterThan(0)
  expect(photos.length).toBeLessThanOrEqual(PEOPLE)

  // What the server has now, drawn as far as the screen draws each column.
  const served = async (first: number) => (await owner.board(project.id)).columns.flatMap((column) => column.tickets.slice(0, first).map((ticket) => ticket.id))
  const moveFirst = async (ofColumn: number, toColumn: number) => {
    const { columns } = await owner.board(project.id)
    const ticket = columns[ofColumn]!.tickets[0]!
    const full = await owner.ticket(ticket.id)
    await owner.moveTicket(ticket.id, columns[toColumn]!.stateId, full.revisionNo)
    return ticket.id
  }
  await sockets.cut()
  await expect(pill).toContainText('Reconnecting')
  const moved = await moveFirst(0, 1)
  await sockets.restore(page)
  await expect.poll(drawnCards).toEqual(await served(length))
  expect(await drawnCards()).toContain(moved)

  // The Table of the same Project: further drawn, everything selected (also what is not drawn), then the same again.
  await page.goto(`${work}?layout=table&d=1&group=NONE`)
  const rows = page.locator('.work-table tbody tr[data-ticket-id]')
  await expect(rows).toHaveCount(200)
  await more.scrollIntoViewIfNeeded()
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(300)
  const drawn = await rows.count()
  await page.getByRole('checkbox', { name: 'Select all' }).check()
  const selected = page.getByText(`${ALL} selected`)
  await expect(selected).toBeVisible()

  // The Table lists by State: the changed Ticket leaves the part that is drawn, and the next one comes into it.
  const second = (await rows.nth(1).getAttribute('data-ticket-id'))!
  await sockets.cut()
  await expect(pill).toContainText('Reconnecting')
  const full = await owner.ticket(second)
  const { columns } = await owner.board(project.id)
  await owner.moveTicket(second, columns[1]!.stateId, full.revisionNo)
  await sockets.restore(page)
  await expect(page.locator(`tr[data-ticket-id="${second}"]`)).toHaveCount(0)
  await expect(rows).toHaveCount(drawn)
  expect(await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-ticket-id')!))).toEqual((await served(TICKETS)).slice(0, drawn))
  await expect(selected).toBeVisible()
})
