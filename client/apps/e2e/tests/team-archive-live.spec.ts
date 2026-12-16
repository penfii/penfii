import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, signedInContext } from '../support/api'

// Step 16: archiving a Team turns its channels read-only, and restoring it makes them writable again, on the channel pages that
// are already open: the composer becomes the read-only notice at once, the text typed in it is kept, and a restore brings the
// composer back with that text. No reload on the reader's side.

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  expect(response.status(), `${method} ${path}: ${await response.text()}`).toBeLessThan(300)
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

async function idOf(email: string): Promise<string> {
  const context = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080' })
  try {
    return (await (await apiAs(context, email)).me()).id
  } finally {
    await context.dispose()
  }
}

test('an open channel page turns read-only when its Team is archived, keeps the typed text, and writable again on restore', async ({ browser, request, watchPage }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const reader = await owner.newPerson(workspaceId, 'teamlive')
  const readerId = await idOf(reader.email)
  const ownerId = (await owner.me()).id
  const tag = randomUUID().slice(0, 5)
  const team = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/teams`, {
    name: `e2e team live ${tag}`,
    members: [{ userId: ownerId, role: 'MANAGER' }, { userId: readerId, role: 'MEMBER' }],
  })
  const project = await owner.createProject(workspaceId, `e2e team live ${tag}`)
  await call(request, 'PUT', `/v1/projects/${project.id}/teams/${team.id}`, {})
  await call(request, 'PUT', `/v1/projects/${project.id}/teams/${team.id}/participation`, { role: 'EDITOR' })
  const channel = await call<{ id: string; conversationId?: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/channels`, {
    name: `e2e-team-live-${tag}`, visibility: 'PUBLIC', teamId: team.id, projectId: project.id,
  })
  const conversationId = channel.conversationId ?? channel.id

  const { context, page } = await signedInContext(browser, reader.email, watchPage)
  // A message of the reader's own, so Edit and Delete are theirs to have.
  const sent = await context.request.post(`/v1/conversations/${conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'a message to act on', threadRootId: null, replyToId: null },
  })
  expect(sent.ok()).toBe(true)
  await page.goto(`/w/${workspaceId}/c/${conversationId}`)
  const message = page.locator('.message', { hasText: 'a message to act on' })
  const openMore = async () => {
    await message.hover()
    await message.getByRole('button', { name: 'Message actions' }).click()
    return page.getByRole('menu', { name: 'Message actions' })
  }
  // Writable: the message offers its write actions.
  const writableMenu = await openMore()
  await expect(writableMenu.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await expect(writableMenu.getByRole('menuitem', { name: 'Delete' })).toBeVisible()
  await expect(message.locator('.hover-actions .reaction-bar button').first()).toBeVisible()
  await page.keyboard.press('Escape')
  const composer = page.getByRole('textbox', { name: 'Write a message' })
  await composer.click()
  await page.keyboard.type('half written when the Team is archived')
  const note = page.getByText('The Team is archived, so this channel is read-only.')
  await expect(note).toHaveCount(0)
  // Give the user socket a moment to open before the change.
  await page.waitForTimeout(1500)

  await call(request, 'POST', `/v1/workspaces/${workspaceId}/teams/${team.id}/archive`, {})
  await expect(note).toBeVisible()
  await expect(composer).toHaveCount(0)
  // The message on the same open page stops offering what writes (no reaction, no Edit, no Delete) and keeps what reads.
  const readOnlyMenu = await openMore()
  await expect(readOnlyMenu.getByRole('menuitem', { name: 'Copy' })).toBeVisible()
  await expect(readOnlyMenu.getByRole('menuitem', { name: 'Edit' })).toHaveCount(0)
  await expect(readOnlyMenu.getByRole('menuitem', { name: 'Delete' })).toHaveCount(0)
  await expect(message.locator('.hover-actions .reaction-bar button')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await call(request, 'POST', `/v1/workspaces/${workspaceId}/teams/${team.id}/restore`, {})
  await expect(note).toHaveCount(0)
  await expect(composer).toBeVisible()
  await expect(composer).toContainText('half written when the Team is archived')
  const restoredMenu = await openMore()
  await expect(restoredMenu.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
  await expect(restoredMenu.getByRole('menuitem', { name: 'Delete' })).toBeVisible()
  await context.close()
})
