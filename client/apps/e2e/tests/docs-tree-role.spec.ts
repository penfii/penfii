import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// A Project role given or taken: the Docs the person may read change with it, and the Docs hub they have open follows
// without a reload (the user socket ends on the change and, opening again, makes the Docs lists read again).

const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

test('the open Docs hub shows a Project-visible Doc when its person is given a Project role, and drops it when it is taken', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const reader = await owner.newPerson(workspaceId, `docs${tag}`)
  const readerRequest = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const readerId = (await (await apiAs(readerRequest, reader.email)).me()).id
  const project = await owner.createProject(workspaceId, `QA docs role ${tag}`)
  const title = `Project page ${tag}`
  await call(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title, visibility: 'PROJECT', projectId: project.id, scopeProjectId: project.id })

  await logIn(page, reader.email)
  // The person's socket has said it is ready before the role changes: the change is then a notice to it, not part of loading the page.
  const ready = new Promise<void>((resolve) => {
    page.on('websocket', (socket) => {
      if (socket.url().endsWith('/v1/ws/user')) socket.on('framereceived', (frame) => { if (String(frame.payload).includes('user.ready')) resolve() })
    })
  })
  await page.goto(`/w/${workspaceId}/docs`)
  await ready
  const tree = page.getByRole('navigation').getByText(title)
  await expect(page.getByRole('navigation').first()).toBeVisible()
  await expect(tree).toHaveCount(0)
  await page.evaluate(() => { (window as unknown as { __samePage: boolean }).__samePage = true })

  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${readerId}`, { role: 'VIEWER' })
  await expect(tree).toBeVisible({ timeout: 15_000 })

  await call(request, 'DELETE', `/v1/projects/${project.id}/grants/${readerId}`)
  await expect(tree).toHaveCount(0, { timeout: 15_000 })
  expect(await page.evaluate(() => (window as unknown as { __samePage?: boolean }).__samePage)).toBe(true)
})
