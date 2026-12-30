import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, call, deviceOf, logIn } from '../support/api'
import { heldSockets } from '../support/sockets'
import { expect, test } from '../support/test'

// PFI-344: what happens after a screen has read and before its user socket is ready is told by no notice. The order is made
// here: the socket is refused while the screen reads, the change is made, and only then is the socket let in.

/** What the three browsers say about a refused socket. */
const REFUSED = /WebSocket|CLOSE_NORMAL|establish a connection to the server at ws:/

/** A person signed in on `page` with the user socket refused from the next screen on. */
async function prepared(page: Page, request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'first-ready')
  const own = await deviceOf(person.email)
  const personId = (await call<{ id: string }>(own, 'GET', '/v1/me')).id
  await logIn(page, person.email)
  await page.goto('about:blank')
  const sockets = await heldSockets(page, /\/v1\/ws\/user/)
  await sockets.cut()
  return { owner, workspaceId, own, personId, sockets }
}

test('a notification made before the first user socket shows without a reload', async ({ page, request, allowProblem }) => {
  allowProblem(REFUSED)
  const { owner, workspaceId, own, personId, sockets } = await prepared(page, request)
  const project = await owner.createProject(workspaceId, `e2e-first-ready ${randomUUID().slice(0, 6)}`)
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === `/v1/workspaces/${workspaceId}/inbox` && response.ok())
  await page.goto(`/w/${workspaceId}/inbox`)
  await answered
  const rows = page.locator('.inbox-row')
  await expect(rows).toHaveCount(0)

  const title = `e2e-first-ready-${randomUUID().slice(0, 8)}`
  await call(request, 'POST', `/v1/projects/${project.id}/tickets`, { title, assigneeId: personId })
  // The server has made the notification; the screen has heard nothing of it.
  await expect.poll(async () => (await call<{ items: unknown[] }>(own, 'GET', `/v1/workspaces/${workspaceId}/inbox?state=unread`)).items.length).toBeGreaterThan(0)
  await expect(rows).toHaveCount(0)

  await sockets.restore(page)
  await expect(rows.filter({ hasText: title })).toBeVisible()
  await own.dispose()
})

test('a message written before the first user socket is counted without a reload', async ({ page, request, allowProblem }) => {
  allowProblem(REFUSED)
  const { owner, workspaceId, own, personId, sockets } = await prepared(page, request)
  const channel = await owner.createChannel(workspaceId, `e2e-first-ready-${randomUUID().slice(0, 8)}`)
  await owner.addChannelMember(channel.id, personId)
  await page.goto(`/w/${workspaceId}/chat`)
  const row = page.locator('.channel-row, .conv-row', { hasText: channel.name }).first()
  // The other specs of a run add channels to this workspace, and the list folds the ones past its limit away.
  const more = page.getByRole('button', { name: /^Show \d+ more channels$/ }).first()
  await expect(row.or(more).first()).toBeVisible()
  if (!(await row.isVisible())) await more.click()
  await expect(row).toBeVisible()

  await owner.sendMessage(channel.conversationId, 'said before the socket')
  await expect(row.locator('.unread-count')).toHaveCount(0)

  await sockets.restore(page)
  await expect(row.locator('.unread-count')).toHaveText('1')
  await own.dispose()
})
