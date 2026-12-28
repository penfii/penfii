import { randomUUID } from 'node:crypto'
import { request as newRequest, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call } from '../support/api'

// PFI-276: what another person changes shows in My Work and in the Doc tree while they are open and connected: no reload,
// no move and no return to the tab. None of the changes before the last one moves the access version, so only the notices
// of the user socket can bring them.

async function openReady(page: Page, url: string) {
  const ready = new Promise<void>((resolve) => {
    page.on('websocket', (socket) => {
      if (socket.url().endsWith('/v1/ws/user')) socket.on('framereceived', (frame) => { if (String(frame.payload).includes('user.ready')) resolve() })
    })
  })
  await page.goto(url)
  await ready
}

test('My Work and the Doc tree of one person follow what another does', async ({ browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const person = await owner.newPerson(workspaceId, `live${tag}`)
  const personRequest = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const personId = (await (await apiAs(personRequest, person.email)).me()).id
  const project = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/projects`, { name: `QA live ${tag}`, teamIds: [], ticketPrefix: `V${tag.toUpperCase()}`.slice(0, 7) })
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })

  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
  await logIn(await context.newPage(), person.email)
  const myWork = await context.newPage()
  await openReady(myWork, `/w/${workspaceId}/my-work`)
  const docs = await context.newPage()
  await openReady(docs, `/w/${workspaceId}/docs`)

  const title = `Ticket ${tag}`
  let ticket = await call<{ id: string; revisionNo: number }>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title, hierarchyKind: 'TASK', assigneeId: personId })
  await expect(myWork.getByText(title).first()).toBeVisible()
  ticket = await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, assigneeId: null })
  await expect(myWork.getByText(title)).toHaveCount(0)
  await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, assigneeId: personId })
  await expect(myWork.getByText(title).first()).toBeVisible()

  const tree = docs.locator('.doc-tree')
  const page = (name: string) => tree.getByRole('link', { name: new RegExp(`${name} ${tag}`) })
  const upper = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `Upper ${tag}`, visibility: 'WORKSPACE' })
  await expect(page('Upper')).toBeVisible()
  const made = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `Made ${tag}`, visibility: 'WORKSPACE' })
  await expect(page('Made')).toBeVisible()
  await call(request, 'PATCH', `/v1/docs/${made.id}`, { title: `Named ${tag}` })
  await expect(page('Named')).toBeVisible()
  await expect(page('Made')).toHaveCount(0)
  // Moved under another page, it is no longer a row of the top level until that page is opened.
  await call(request, 'POST', `/v1/docs/${made.id}/move`, { parentId: upper.id })
  await expect(page('Named')).toHaveCount(0)
  await tree.getByRole('button', { name: new RegExp(`Upper ${tag}`) }).first().click()
  await expect(page('Named')).toBeVisible()
  await call(request, 'DELETE', `/v1/docs/${made.id}`)
  await expect(page('Named')).toHaveCount(0)

  await call(request, 'DELETE', `/v1/projects/${project.id}/grants/${personId}`)
  await expect(myWork.getByText(title)).toHaveCount(0, { timeout: 15_000 })
  await context.close()
  await personRequest.dispose()
})
