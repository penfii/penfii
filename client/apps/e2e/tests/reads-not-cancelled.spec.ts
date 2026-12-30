import { randomUUID } from 'node:crypto'
import type { Request } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, call, logIn } from '../support/api'
import { projectSocketReady } from '../support/multiUser'

// The favorites are read again by several things in the same moment: a screen that mounts late, and the change batch of a
// Project's live feed. The second invalidation supersedes the first read, and a read cut off on the wire is a failed request
// to the browser (Firefox NS_BINDING_ABORTED, WebKit "Load request cancelled"): it showed in about 1 of 500 runs of the echo
// specs. A change of a Ticket reads the favorites only when the Ticket is on them (PFI-325), so the Ticket changed here is one.
// The order is made: the first read is held on the wire while a second change of the Ticket makes the batch mark the
// favorites old again. The held read must still be there, and finish.
test('a read of the favorites that a second change of a favorite Ticket supersedes is not cut off on the wire', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const name = `QA reads ${randomUUID().slice(0, 6)}`
  const project = await owner.createProject(workspaceId, name)
  const ticket = await owner.createTicket(project.id, 'A favorite')
  const rename = async (title: string) => {
    const { revisionNo } = await call<{ revisionNo: number }>(request, 'GET', `/v1/tickets/${ticket.id}`)
    await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: revisionNo, title })
  }
  await call(request, 'PUT', `/v1/workspaces/${workspaceId}/favorites`, { kind: 'TICKET', targetId: ticket.id })
  await logIn(page, accountA.email)
  const ready = projectSocketReady(page)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await ready
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()

  const favorites = (request: Request) => request.method() === 'GET' && new URL(request.url()).pathname === `/v1/workspaces/${workspaceId}/favorites`
  const failed: string[] = []
  page.on('requestfailed', (request) => { if (favorites(request)) failed.push(request.failure()?.errorText ?? 'unknown') })

  // Everything the first screen reads is in before the held read starts.
  await expect.poll(async () => page.evaluate(() => performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/favorites')).length)).toBeGreaterThan(0)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started: Request[] = []
  page.on('request', (request) => { if (favorites(request)) started.push(request) })
  await page.route(`**/v1/workspaces/${workspaceId}/favorites`, async (route) => {
    // Only the first read of this test is held; the one that supersedes it goes through.
    if (started.length <= 1) await gate
    await route.continue().catch(() => undefined)
  })

  // A Ticket that is on no list: its card comes, and the favorites are left alone.
  await owner.createTicket(project.id, 'Made elsewhere')
  await expect(page.getByRole('article').filter({ hasText: 'Made elsewhere' })).toBeAttached()
  expect(started.length, 'no read of the favorites for a Ticket that is not one').toBe(0)

  await rename('Changed elsewhere, the first time')
  await expect.poll(() => started.length, 'the first read is on the wire').toBeGreaterThanOrEqual(1)
  // The second change makes the batch mark the favorites old again while the first read is held.
  await rename('Changed elsewhere, the second time')
  await expect.poll(() => started.length, 'a second read is on the wire').toBeGreaterThanOrEqual(2)
  release()
  await expect(page.getByRole('article').filter({ hasText: 'Changed elsewhere, the second time' })).toBeAttached()
  expect((await started[0].response())?.status(), 'the held read is answered').toBe(200)
  expect(failed, 'no read of the favorites was cut off').toEqual([])
  await call(request, 'DELETE', `/v1/workspaces/${workspaceId}/favorites/TICKET/${ticket.id}`)
})
