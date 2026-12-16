import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, signedInContext } from '../support/api'
import { expect, test } from '../support/test'

// PFI-058: a Mirror card is dragged on its own Board, to another column and within the Mirror cards of a column. A drag
// is a placement of that card only: the source Ticket's status and the Ticket's Mirror on another Board stay as they
// were. The List shows the Mirrors apart from the Project's Tickets, and only to someone who reads the source.

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

type Workflow = { states: Array<{ id: string; name: string; isInitial: boolean }> }
type Placement = { id: string; project: { id: string }; status: { id: string }; version: number }
type Source = { statusId: string; revisionNo: number }

/** A source Project with two Tickets mirrored onto a target Board, and the first also onto a second Board. */
async function world(request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = `qa-mirror-drag-${randomUUID().slice(0, 6)}`
  const source = await owner.createProject(workspace, `${tag} source`)
  const target = await owner.createProject(workspace, `${tag} target`)
  const second = await owner.createProject(workspace, `${tag} second`)
  const one = await owner.createTicket(source.id, `${tag} one`)
  const two = await owner.createTicket(source.id, `${tag} two`)
  const real = await owner.createTicket(target.id, `${tag} real`)
  const initial = async (project: string) => (await call<Workflow>(request, 'GET', `/v1/projects/${project}/workflow`)).states.find((state) => state.isInitial)!.id
  for (const ticket of [one, two]) await call(request, 'POST', `/v1/tickets/${ticket.id}/mirrors`, { projectId: target.id, statusId: await initial(target.id) })
  await call(request, 'POST', `/v1/tickets/${one.id}/mirrors`, { projectId: second.id, statusId: await initial(second.id) })
  const placements = async (ticket: string) => (await call<{ items: Placement[] }>(request, 'GET', `/v1/tickets/${ticket}/mirrors`)).items
  const sourceOf = (ticket: string) => call<Source>(request, 'GET', `/v1/tickets/${ticket}`)
  const url = (project: string, layout: 'board' | 'table') => `/w/${workspace}/projects/${project}/work?layout=${layout}`
  return { workspace, tag, source, target, second, one, two, real, placements, sourceOf, url }
}

const mirrorCard = (scope: Page | Locator, key: string) => scope.getByRole('article', { name: `${key} (Mirror)` })

/** The keys of the Mirror cards of a column, top to bottom. */
async function mirrorKeys(page: Page, column: string): Promise<string[]> {
  const labels = await page.getByRole('region', { name: column }).getByRole('article', { name: /\(Mirror\)$/ }).evaluateAll((cards) => cards.map((card) => card.getAttribute('aria-label') ?? ''))
  return labels.map((label) => label.replace(' (Mirror)', ''))
}

test('a Mirror card is dragged to another column and within its Mirrors, and nothing else moves', async ({ page }) => {
  const request = page.request
  const w = await world(request)
  const before = { one: await w.sourceOf(w.one.id), two: await w.sourceOf(w.two.id), real: await w.sourceOf(w.real.id) }
  const elsewhere = (await w.placements(w.one.id)).find((placement) => placement.project.id === w.second.id)!

  await page.goto(w.url(w.target.id, 'board'))
  await expect(mirrorCard(page.getByRole('region', { name: 'Todo' }), w.one.key)).toBeVisible()
  expect(await mirrorKeys(page, 'Todo')).toEqual([w.one.key, w.two.key])

  // To another column: the card goes there, after the real cards.
  const doing = page.getByRole('region', { name: 'In Progress' })
  await mirrorCard(page, w.one.key).dragTo(doing)
  await expect(mirrorCard(doing, w.one.key)).toBeVisible()
  // Onto the top of that card: before it, in the same column.
  await mirrorCard(page, w.two.key).dragTo(mirrorCard(doing, w.one.key), { targetPosition: { x: 24, y: 4 } })
  await expect.poll(() => mirrorKeys(page, 'In Progress')).toEqual([w.two.key, w.one.key])
  // Within the Mirrors of the column: the first card back above the other one.
  await mirrorCard(doing, w.one.key).dragTo(mirrorCard(doing, w.two.key), { targetPosition: { x: 24, y: 4 } })
  await expect.poll(() => mirrorKeys(page, 'In Progress')).toEqual([w.one.key, w.two.key])

  // The order is the server's: a reload shows it again.
  await page.reload()
  await expect.poll(() => mirrorKeys(page, 'In Progress')).toEqual([w.one.key, w.two.key])
  expect(await mirrorKeys(page, 'Todo')).toEqual([])
  await expect(page.getByRole('region', { name: 'Todo' }).getByText(`${w.tag} real`)).toBeVisible()

  // Nothing of the sources, the real card or the Ticket's Mirror on the other Board changed.
  expect(await w.sourceOf(w.one.id)).toMatchObject(before.one)
  expect(await w.sourceOf(w.two.id)).toMatchObject(before.two)
  expect(await w.sourceOf(w.real.id)).toMatchObject(before.real)
  const after = (await w.placements(w.one.id)).find((placement) => placement.project.id === w.second.id)!
  expect({ status: after.status.id, version: after.version }).toEqual({ status: elsewhere.status.id, version: elsewhere.version })
})

test('the List shows Mirror rows apart, with the source status, and only to someone who reads the source', async ({ page, browser, watchPage, allowProblem }) => {
  allowProblem(/40[34] |Failed to load resource/)
  const request = page.request
  const w = await world(request)
  const placed = (await w.placements(w.one.id)).find((placement) => placement.project.id === w.target.id)!
  const doing = (await call<Workflow>(request, 'GET', `/v1/projects/${w.target.id}/workflow`)).states.find((state) => state.name === 'In Progress')!.id
  await call(request, 'PATCH', `/v1/tickets/${w.one.id}/mirrors/${placed.id}`, { statusId: doing })

  await page.goto(w.url(w.target.id, 'table'))
  const rows = page.getByRole('region', { name: 'Mirrors on this board' })
  const row = mirrorCard(rows, w.one.key)
  await expect(row).toContainText('Mirror')
  await expect(row).toContainText(`${w.tag} source`)
  await expect(row).toContainText('Source status: Todo')
  await expect(row).toContainText('Column here: In Progress')
  await expect(mirrorCard(rows, w.two.key)).toContainText('Column here: Todo')
  // The real Ticket is a row of the List; the Mirrors are not among its rows.
  await expect(page.getByText(`${w.tag} real`)).toBeVisible()
  await expect(rows.getByText(`${w.tag} real`)).toHaveCount(0)
  await expect(rows.getByRole('checkbox')).toHaveCount(0)

  const { context, page: viewer } = await signedInContext(browser, accountB.email, watchPage)
  try {
    const me = await (await viewer.request.get('/v1/me')).json() as { id: string }
    // A viewer of the target alone sees the real Ticket and nothing of the source.
    await call(request, 'PUT', `/v1/projects/${w.target.id}/grants/${me.id}`, { role: 'VIEWER' })
    await viewer.goto(w.url(w.target.id, 'table'))
    await expect(viewer.getByText(`${w.tag} real`)).toBeVisible()
    await expect(viewer.getByRole('region', { name: 'Mirrors on this board' })).toHaveCount(0)
    await expect(viewer.locator('body')).not.toContainText(`${w.tag} one`)
    await viewer.goto(w.url(w.target.id, 'board'))
    await expect(viewer.getByText(`${w.tag} real`)).toBeVisible()
    await expect(viewer.getByRole('article', { name: /\(Mirror\)$/ })).toHaveCount(0)
    // With the source readable, the rows show; a viewer cannot drag a card.
    await call(request, 'PUT', `/v1/projects/${w.source.id}/grants/${me.id}`, { role: 'VIEWER' })
    await viewer.goto(w.url(w.target.id, 'table'))
    await expect(mirrorCard(viewer.getByRole('region', { name: 'Mirrors on this board' }), w.one.key)).toContainText('Source status: Todo')
    await viewer.goto(w.url(w.target.id, 'board'))
    await expect(mirrorCard(viewer, w.one.key)).toHaveAttribute('draggable', 'false')
  } finally {
    await context.close()
  }
})
