import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call, deviceOf } from '../support/api'
import { CUT_SOCKET, cuttableSockets } from '../support/sockets'

// PFI-271 scenario 7 (PFI-276 + 228 + 267): My Work, drawn further than at first, misses a change of assignee and the loss
// of a Project while disconnected. Connected again it matches the API, keeps what was drawn and the scroll, and shows no
// Ticket of the Project lost.

test('My Work catches up after a disconnect and keeps its length and place', async ({ browser, context, page, request, allowProblem }) => {
  test.setTimeout(90_000)
  allowProblem(new RegExp(`status of 40[34]|${CUT_SOCKET.source}`))
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'mywork')
  const theirs = await deviceOf(person.email)
  const personId = (await call<{ id: string }>(theirs, 'GET', '/v1/me')).id
  const tag = randomUUID().slice(0, 6)
  const seeded = async (name: string, count: number) => {
    const project = await owner.createProject(workspaceId, `e2e-${name} ${tag}`)
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })
    const tickets: Array<{ id: string; title: string; revisionNo: number }> = []
    for (let from = 0; from < count; from += 8) {
      tickets.push(...await Promise.all(Array.from({ length: Math.min(8, count - from) }, (_, n) => {
        const title = `${name} ${tag} ${from + n + 1}`
        return call<{ id: string; revisionNo: number }>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title, hierarchyKind: 'TASK', assigneeId: personId })
          .then((made) => ({ ...made, title }))
      })))
    }
    return { id: project.id, tickets }
  }
  const lost = await seeded('lost', 10)
  const kept = await seeded('kept', 240)

  const sockets = await cuttableSockets(context)
  await logIn(page, person.email)
  await page.goto(`/w/${workspaceId}/my-work?layout=table&d=1&group=NONE`)
  const rows = page.locator('.work-table tbody tr[data-ticket-id]')
  await expect(rows).toHaveCount(200)
  // The end of the list draws more when it comes into view.
  await page.locator('.cap-more').scrollIntoViewIfNeeded()
  await expect(rows).toHaveCount(250)
  // The row a person reads in the middle of the list, and where it stands on the screen.
  const read = page.locator(`tr[data-ticket-id="${kept.tickets[120]!.id}"]`)
  await read.scrollIntoViewIfNeeded()
  const place = async () => Math.round((await read.boundingBox())!.y)
  const top = await place()

  // The same person on another device, never cut, to know when each change has been told. A notice still on its way when
  // this socket is back would bring the list up to date by itself, and the catch-up would not be needed.
  const elsewhere = await browser.newContext()
  const other = await elsewhere.newPage()
  const told: string[] = []
  other.on('websocket', (socket) => {
    if (socket.url().includes('/v1/ws/user')) socket.on('framereceived', (frame) => told.push((JSON.parse(String(frame.payload)) as { type: string }).type))
  })
  await logIn(other, person.email)
  await expect.poll(() => told).toContain('user.ready')

  await sockets.cut()
  await expect(page.locator('.connection-pill')).toContainText('Reconnecting')
  told.length = 0
  const unassigned = kept.tickets[3]!
  await call(request, 'PATCH', `/v1/tickets/${unassigned.id}`, { expectedRevision: unassigned.revisionNo, assigneeId: null })
  await expect.poll(() => told).toContain('work.changed')
  told.length = 0
  await call(request, 'DELETE', `/v1/projects/${lost.id}/grants/${personId}`)
  // A change of access ends the user socket: the next `user.ready` says this one has been told.
  await expect.poll(() => told).toContain('user.ready')
  await elsewhere.close()
  await sockets.restore(page)

  await expect(rows).toHaveCount(239)
  const served = await call<{ tickets: Array<{ id: string }> }>(theirs, 'GET', `/v1/workspaces/${workspaceId}/work?scope=WORKSPACE&lens=ASSIGNED`)
  const drawn = await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-ticket-id')!))
  expect([...drawn].sort()).toEqual(served.tickets.map((ticket) => ticket.id).sort())
  await expect(page.getByText(`lost ${tag}`)).toHaveCount(0)
  await expect(read).toBeInViewport()
  // The rows above it can only have lost the one that left.
  expect(Math.abs(await place() - top)).toBeLessThan(100)
  await theirs.dispose()
})
