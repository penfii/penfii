import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, signedInContext } from '../support/api'
import { expect, test } from '../support/test'

// PFI-058: a Ticket shown on another Project's Board (a Mirror). The Ticket stays single: its status, title and counts are the
// source's, and a Mirror card is only a placement in the other Project's own workflow.

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

type Workflow = { version: number; states: Array<{ id: string; name: string; isInitial: boolean }> }
type Board = { columns: Array<{ name: string; stateId: string; ticketCount: number; mirrorCount: number; tickets: unknown[]; mirrors: Array<{ ticket: { id: string }; canPlace: boolean; canRemove: boolean }> }> }

/** A source Project with one Ticket, a plain target and a target with its own extra column. Names are unique to the test. */
async function world(request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = `qa-mirror-${randomUUID().slice(0, 6)}`
  const source = await owner.createProject(workspace, `${tag} source`)
  const plain = await owner.createProject(workspace, `${tag} plain`)
  const qa = await owner.createProject(workspace, `${tag} qa`)
  const flow = await call<Workflow>(request, 'GET', `/v1/projects/${qa.id}/workflow`)
  await call(request, 'POST', `/v1/projects/${qa.id}/workflow/states`, { expectedWorkflowVersion: flow.version, name: 'QA Testing', category: 'IN_PROGRESS', position: 1 })
  const ticket = await owner.createTicket(source.id, `${tag} shared work`)
  const stateOf = async (project: string, name: string) => (await call<Workflow>(request, 'GET', `/v1/projects/${project}/workflow`)).states.find((state) => state.name === name)!.id
  const board = (project: string) => call<Board>(request, 'GET', `/v1/projects/${project}/board`)
  const url = (project: string, ticketId?: string) => `/w/${workspace}/projects/${project}/work${ticketId ? `?panel=ticket%3A${ticketId}` : ''}`
  return { owner, workspace, tag, source, plain, qa, ticket, stateOf, board, url }
}

test('a Ticket is mirrored from its More menu, placed on its own, followed live and removed without touching the source', async ({ page }) => {
  const request = page.request
  const w = await world(request)
  await page.goto(w.url(w.source.id, w.ticket.id))
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Mirror' }).click()
  const dialog = page.getByRole('dialog', { name: `Mirror ${w.ticket.key}` })
  // The source is shown, not chosen; the person picks another Project and one of its columns.
  await expect(dialog).toContainText('Source status')
  await expect(dialog.getByLabel('Target project').getByRole('option', { name: `${w.tag} source` })).toHaveCount(0)
  await dialog.getByLabel('Target project').selectOption({ label: `${w.tag} qa` })
  await expect(dialog.getByLabel('Board column').getByRole('option', { name: 'QA Testing' })).toHaveCount(1)
  await dialog.getByLabel('Board column').selectOption({ label: 'QA Testing' })
  await dialog.getByRole('button', { name: 'Add mirror' }).click()
  await expect(dialog).toHaveCount(0)

  // The detail keeps the source status apart from the placement.
  const section = page.getByRole('region', { name: 'Mirrors' })
  await expect(section).toContainText('Source status: Todo')
  await expect(section).toContainText(`${w.tag} qa · QA Testing`)

  // The target Board: a Mirror card, counted apart; nothing of the real counts changes.
  await section.getByRole('button', { name: 'Open board' }).click()
  await expect(page).toHaveURL(w.url(w.qa.id))
  const card = page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })
  await expect(card).toContainText('Mirror')
  await expect(card).toContainText(`${w.tag} source`)
  await expect(card).toContainText('Source status: Todo')
  await expect(page.getByRole('region', { name: 'QA Testing' })).toContainText('+ 1 Mirror')
  let target = await w.board(w.qa.id)
  expect(target.columns.map((column) => [column.name, column.ticketCount, column.mirrorCount])).toContainEqual(['QA Testing', 0, 1])
  expect(target.columns.reduce((sum, column) => sum + column.tickets.length, 0)).toBe(0)

  // Placing the card in another column is not a status change of the Ticket.
  await card.getByLabel('Move to column on this board').selectOption({ label: 'In Progress' })
  await expect(page.getByRole('region', { name: 'In Progress' }).getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toBeVisible()
  const detail = await call<{ statusId: string; revisionNo: number }>(request, 'GET', `/v1/tickets/${w.ticket.id}`)
  expect(detail.statusId).toBe(w.ticket.statusId)
  expect(detail.revisionNo).toBe(w.ticket.revisionNo)

  // A change of the source reaches this open Board of another Project, with no reload.
  await call(request, 'PATCH', `/v1/tickets/${w.ticket.id}`, { expectedRevision: detail.revisionNo, title: `${w.tag} renamed` })
  await expect(page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toContainText(`${w.tag} renamed`)

  // Archiving the source hides the card; unarchiving brings it back where it was.
  await call(request, 'POST', `/v1/tickets/${w.ticket.id}/commands/archive`, {})
  await expect(page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toHaveCount(0)
  await call(request, 'POST', `/v1/tickets/${w.ticket.id}/commands/unarchive`, {})
  await expect(page.getByRole('region', { name: 'In Progress' }).getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toBeVisible()

  // Removing the placement asks first, removes only that placement and leaves the Ticket.
  await page.goto(w.url(w.source.id, w.ticket.id))
  const detailSection = page.getByRole('region', { name: 'Mirrors' })
  await detailSection.getByRole('button', { name: 'Remove mirror' }).click()
  await expect(detailSection).toContainText('Removes only this placement')
  await detailSection.getByRole('group').getByRole('button', { name: 'Remove mirror' }).click()
  await expect(detailSection).toHaveCount(0)
  target = await w.board(w.qa.id)
  expect(target.columns.every((column) => column.mirrorCount === 0)).toBe(true)
  expect((await call<{ id: string }>(request, 'GET', `/v1/tickets/${w.ticket.id}`)).id).toBe(w.ticket.id)
})

test('a person sees a Mirror card only with a role in both Projects, and cannot move it as a viewer', async ({ browser, request, watchPage, allowProblem }) => {
  allowProblem(/40[34] |Failed to load resource/)
  const w = await world(request)
  const states = await call<Workflow>(request, 'GET', `/v1/projects/${w.plain.id}/workflow`)
  await call(request, 'POST', `/v1/tickets/${w.ticket.id}/mirrors`, { projectId: w.plain.id, statusId: states.states.find((state) => state.isInitial)!.id })
  const { context, page } = await signedInContext(browser, accountB.email, watchPage)
  try {
    const me = await (await page.request.get('/v1/me')).json() as { id: string }
    // A viewer of the target alone: the Board opens, with no card and no count (the source is not theirs to read).
    await call(request, 'PUT', `/v1/projects/${w.plain.id}/grants/${me.id}`, { role: 'VIEWER' })
    await page.goto(w.url(w.plain.id))
    await expect(page.getByRole('heading', { name: `${w.tag} plain` }).first()).toBeVisible()
    await expect(page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toHaveCount(0)
    await expect(page.getByText('Mirror', { exact: false }).filter({ hasText: /\+ \d+ Mirror/ })).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText(w.tag + ' shared work')
    // With the source readable too, the card shows, without the controls of an editor.
    await call(request, 'PUT', `/v1/projects/${w.source.id}/grants/${me.id}`, { role: 'VIEWER' })
    // A new role is told to the open Board (the person's access changed), which reads the Project again: no reload.
    const card = page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card.getByLabel('Move to column on this board')).toHaveCount(0)
    await expect(card.getByRole('button', { name: 'Remove mirror' })).toHaveCount(0)
    // An editor of the target may place it.
    await call(request, 'PUT', `/v1/projects/${w.plain.id}/grants/${me.id}`, { role: 'EDITOR' })
    await page.reload()
    await expect(page.getByRole('article', { name: `${w.ticket.key} (Mirror)` }).getByLabel('Move to column on this board')).toBeVisible()
    // Losing the source takes the card away again.
    await call(request, 'DELETE', `/v1/projects/${w.source.id}/grants/${me.id}`)
    await page.reload()
    await expect(page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('moving the source into a Project that mirrors it leaves one card there, a real one', async ({ page }) => {
  const request = page.request
  const w = await world(request)
  const initial = (await call<Workflow>(request, 'GET', `/v1/projects/${w.plain.id}/workflow`)).states.find((state) => state.isInitial)!.id
  await call(request, 'POST', `/v1/tickets/${w.ticket.id}/mirrors`, { projectId: w.plain.id, statusId: initial })
  await page.goto(w.url(w.plain.id))
  await expect(page.getByRole('article', { name: `${w.ticket.key} (Mirror)` })).toBeVisible()
  const { revisionNo } = await call<{ revisionNo: number }>(request, 'GET', `/v1/tickets/${w.ticket.id}`)
  await call(request, 'POST', `/v1/tickets/${w.ticket.id}/commands/move-to-project`, { targetProjectId: w.plain.id, expectedRevision: revisionNo })
  await expect(page.getByRole('article', { name: /\(Mirror\)/ })).toHaveCount(0)
  await expect(page.getByText(`${w.tag} shared work`)).toHaveCount(1)
  const board = await w.board(w.plain.id)
  expect(board.columns.reduce((sum, column) => sum + column.tickets.length, 0)).toBe(1)
  expect(board.columns.every((column) => column.mirrorCount === 0)).toBe(true)
})
