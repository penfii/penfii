import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call, deviceOf } from '../support/api'
import { CUT_SOCKET, cuttableSockets } from '../support/sockets'

// PFI-271 scenario 2 (PFI-254 + 267 + 255): the session is ended from another device while this one has lost its sockets.
// Back again it shows the sign-in page without the connection status, its Push subscription is gone, and the edit that
// was being written is offered after signing in again.

test('a session ended while disconnected: sign-in page, no subscription, and the edit is offered again', async ({ context, page, request, allowProblem }) => {
  allowProblem(new RegExp(`401|${CUT_SOCKET.source}`))
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'revoked', 'ADMIN')
  const project = await owner.createProject(workspaceId, `e2e-revoked ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'A ticket with a comment')
  const other = await deviceOf(person.email)
  const me = await call<{ id: string }>(other, 'GET', '/v1/me')
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${me.id}`, { role: 'EDITOR' })
  await call(other, 'POST', `/v1/tickets/${ticket.id}/comments`, { bodyMd: 'the sent comment' })

  const sockets = await cuttableSockets(context)
  await logIn(page, person.email)
  // This device's subscription, made with its own session, as the browser would make it.
  const key = createECDH('prime256v1')
  await call(page.request, 'POST', '/v1/me/push-subscriptions', {
    endpoint: `https://push.example.test/${randomUUID()}`,
    keys: { p256dh: key.generateKeys('base64url'), auth: randomBytes(16).toString('base64url') },
  })
  const subscriptions = async () => (await call<{ items: unknown[] }>(other, 'GET', '/v1/me/push-subscriptions')).items.length
  expect(await subscriptions()).toBe(1)

  const address = `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`
  await page.goto(address)
  const comment = page.locator('.comment-item-wrap').first()
  await comment.getByRole('button', { name: 'Edit', exact: true }).click()
  const box = comment.locator('textarea')
  await box.fill('half rewritten comment')
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((name) => name.includes('keptEdit')))).toBe(true)

  // The connections that come back read the Board again, and the sign-in page that the ended session brings gives that read up.
  allowProblem(new RegExp(`^request failed: GET [^ ]*/v1/projects/${project.id}/board \\((net::ERR_ABORTED|NS_BINDING_ABORTED|Load request cancelled)\\)$`))
  await sockets.cut()
  const pill = page.locator('.connection-pill')
  await expect(pill).toContainText('Reconnecting')
  await call(other, 'DELETE', '/v1/me/sessions')
  expect(await subscriptions()).toBe(0)
  await sockets.restore(page)

  await expect(page).toHaveURL(/\/login/)
  await expect(page.getByLabel('Password')).toBeVisible()
  await expect(pill).toHaveCount(0)

  await logIn(page, person.email)
  await page.goto(address)
  await comment.getByRole('button', { name: 'Continue editing' }).click()
  await expect(comment.locator('textarea')).toHaveValue('half rewritten comment')
  await other.dispose()
})
