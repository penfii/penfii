import { randomUUID } from 'node:crypto'
import type { Request, Route } from '@playwright/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs } from '../support/api'
import { expect, test } from '../support/test'

// PFI-121, the race behind security-flows:275 in Chromium (`GET …/work` and `GET …/docs/tree` "(net::ERR_ABORTED)" on the page
// of a member who had just been removed), fixed in order here: the member's Home reads are still on the wire when the server
// ends their membership. The server closes their socket; when it opens again the page reads the Workspace, is refused, says
// "You cannot open this workspace", and the screens that asked for those reads are gone, so the app gives them up. That is
// not a failure. The watch judges it by what the page saw first (the refusal), not by how soon after a navigation it came.

const HEADERS = { 'x-penfii-client': '1' }

test('reads of a Workspace the person has just lost are given up by the app after the refusal, not reported as failures', async ({ page, request, allowProblem, expectProblem }) => {
  allowProblem(/40[34] GET .*\/v1\/workspaces\//)
  allowProblem(/failed to load resource.*(403|404)/i)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'lost')
  // Signed in through the context's own requests, so the first document this page loads is the one under test. A page of the
  // sign-in (the Home screen) would still be reading, and have a socket of its own, when `goto` replaces it: the reads held
  // and the `user.ready` waited for below could be that page's, and the member removed before this one had asked for anything.
  const login = await page.context().request.post('/v1/session/login', { headers: HEADERS, data: { email: person.email, password: passwordFor(person.email) } })
  expect(login.ok(), await login.text()).toBe(true)
  const personId = ((await (await page.context().request.get('/v1/me')).json()) as { id: string }).id

  // Hold the Home screen's Workspace reads: they stay on the wire until the app stops them.
  const held: Route[] = []
  const reads = new RegExp(`/v1/workspaces/${workspaceId}/(work|docs/tree)(\\?|$)`)
  await page.route(reads, (route) => { held.push(route) })
  const stopped = new Set<Request>()
  page.on('requestfailed', (failed) => { if (reads.test(failed.url())) stopped.add(failed) })
  // One of each read of this page that is still on the wire.
  const open = () => held.filter((route) => !stopped.has(route.request()))
    .map((route) => new URL(route.request().url()).pathname.split('/').slice(4).join('/')).sort()
  // The page must hear about the removal: its own socket is open (the server says `user.ready`) before the member is removed.
  const socketReady = new Promise<void>((resolve) => {
    page.on('websocket', (socket) => {
      if (!socket.url().endsWith('/v1/ws/user')) return
      socket.on('framereceived', (frame) => { if (String(frame.payload).includes('"user.ready"')) resolve() })
    })
  })
  await page.goto(`/w/${workspaceId}`)
  await socketReady
  await expect.poll(open, { message: 'the Home screen asked for its Workspace reads' }).toEqual(['docs/tree', 'work'])

  const removed = await owner.request.fetch(`/v1/workspaces/${workspaceId}/members/${personId}`, { method: 'DELETE', headers: { ...HEADERS, 'idempotency-key': randomUUID() } })
  expect(removed.status(), await removed.text()).toBeLessThan(300)
  await expect(page.locator('[data-state="workspace-unavailable"]')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'You cannot open this workspace' })).toBeVisible()
  await expect.poll(open, { message: 'every held read was stopped by the app' }).toEqual([])
  expectProblem(new RegExp(`^app gave up a refused Workspace read: GET \\S+/v1/workspaces/${workspaceId}/work\\?`))
  expectProblem(new RegExp(`^app gave up a refused Workspace read: GET \\S+/v1/workspaces/${workspaceId}/docs/tree `))
  for (const route of held) await route.continue().catch(() => undefined)
})
