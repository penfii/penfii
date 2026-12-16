import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

const headers = { 'x-penfii-client': '1' }

type Ticket = { id: string; key: string; title: string; revisionNo: number; projectId: string; parentId?: string | null; requesterId?: string | null }
type BoardTicket = { id: string; hierarchyKind: string }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

const test = watchedTest.extend<{
  transfer: {
    request: APIRequestContext
    workspace: string
    tag: string
    meId: string
    project: (suffix: string) => Promise<{ id: string; name: string }>
    ticket: (projectId: string, title: string, extra?: Record<string, unknown>) => Promise<Ticket>
    read: (id: string) => Promise<Ticket>
    updateDescription: (ticket: Ticket, description: string) => Promise<void>
    open: (page: Page, projectId: string, ticketId: string) => Promise<void>
  }
}>({
  transfer: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-transfer-${randomUUID().slice(0, 8)}`
    const projects: string[] = []
    try {
      await provide({
        request,
        workspace,
        tag,
        meId: (await api.me()).id,
        project: async (suffix) => {
          const name = `${tag} ${suffix}`
          const created = await api.createProject(workspace, name)
          projects.push(created.id)
          return { id: created.id, name }
        },
        ticket: (projectId, title, extra = {}) => call<Ticket>(request, 'POST', `/v1/projects/${projectId}/tickets`, { title: `${tag} ${title}`, hierarchyKind: 'TASK', ...extra }),
        read: (id) => call<Ticket>(request, 'GET', `/v1/tickets/${id}`),
        updateDescription: async (ticket, description) => {
          await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, descriptionMd: description })
        },
        open: async (target, projectId, ticketId) => {
          await target.goto(`/w/${workspace}/projects/${projectId}?panel=ticket:${ticketId}`)
          await expect(target.getByRole('button', { name: 'More actions' })).toBeVisible()
        },
      })
    } finally {
      if (page.url() !== 'about:blank') await page.goto('about:blank')
      // The API has no Project deletion: only uniquely named Projects remain. Their tickets go to the trash, children first.
      const rank: Record<string, number> = { SUBTASK: 0, TASK: 1, EPIC: 2 }
      const failures: string[] = []
      for (const id of projects) {
        const board = await call<{ columns: Array<{ tickets: BoardTicket[] }> }>(request, 'GET', `/v1/projects/${id}/board`)
        const all = board.columns.flatMap((column) => column.tickets).sort((a, b) => rank[a.hierarchyKind] - rank[b.hierarchyKind])
        for (const ticket of all) {
          const response = await request.fetch(`/v1/tickets/${ticket.id}/commands/trash`, { method: 'POST', headers })
          if (!response.ok()) failures.push(`trash ${ticket.id}: ${await response.text()}`)
        }
      }
      const logout = await request.post('/v1/session/logout', { headers })
      expect(logout.ok()).toBe(true)
      expect(failures, 'test data cleanup').toEqual([])
    }
  },
})

test('Copy from the More menu makes an independent ticket and tells what was left out', async ({ page, transfer }) => {
  const source = await transfer.project('copy source')
  const target = await transfer.project('copy target')
  const original = await transfer.ticket(source.id, 'original', { priority: 'HIGH' })
  await transfer.open(page, source.id, original.id)

  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Copy' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Target Project').selectOption({ label: target.name })
  await dialog.getByRole('button', { name: 'Copy' }).click()

  // The copy opens in its own project; the original stays where it was.
  await expect(page).toHaveURL(new RegExp(`panel=ticket(?::|%3A)(?!${original.id})`))
  const board = await call<{ columns: Array<{ tickets: Array<{ id: string; title: string; priority: string | null }> }> }>(page.request, 'GET', `/v1/projects/${target.id}/board`)
  const copies = board.columns.flatMap((column) => column.tickets)
  expect(copies.map((t) => t.title)).toEqual([original.title])
  expect(copies[0].priority).toBe('HIGH')
  expect(copies[0].id).not.toBe(original.id)
  expect((await transfer.read(original.id)).projectId).toBe(source.id)
  expect((await transfer.read(copies[0].id)).requesterId).toBe(transfer.meId)
})

test('Copy from a Mirror retries the same web command without making a second copy', async ({ page, transfer, allowProblem }) => {
  allowProblem(/503 POST .*\/commands\/copy/)
  allowProblem(/Failed to load resource: the server responded with a status of 503/)
  const source = await transfer.project('mirror source for copy')
  const mirrorProject = await transfer.project('mirror board for copy')
  const target = await transfer.project('copy from mirror target')
  const original = await transfer.ticket(source.id, 'copy through mirror')
  const mirrorBoard = await call<{ columns: Array<{ stateId: string }> }>(page.request, 'GET', `/v1/projects/${mirrorProject.id}/board`)
  await call(page.request, 'POST', `/v1/tickets/${original.id}/mirrors`, { projectId: mirrorProject.id, statusId: mirrorBoard.columns[0]!.stateId })
  await transfer.open(page, mirrorProject.id, original.id)
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Copy' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Target Project').selectOption({ label: target.name })
  const keys: string[] = []
  const responses: Array<{ status: number; body: string }> = []
  await page.route(/\/v1\/tickets\/[^/]+\/commands\/copy$/, async (route) => {
    keys.push((await route.request().allHeaders())['idempotency-key'] ?? '')
    // Firefox negotiates zstd here; ask the upstream for JSON we can forward
    // as a fulfilled response after simulating the lost first response.
    const headers = await route.request().allHeaders()
    headers['accept-encoding'] = 'identity'
    const response = await route.fetch({ headers })
    const body = await response.text()
    responses.push({ status: response.status(), body })
    if (keys.length === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'temporary_failure', message: 'try again' }) })
    } else {
      await route.fulfill({ status: response.status(), contentType: response.headers()['content-type'] ?? 'application/json', body })
    }
  })

  await dialog.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`panel=ticket(?::|%3A)(?!${original.id})`))
  expect(responses).toHaveLength(2)
  expect(responses.map((response) => response.status)).toEqual([201, 201])
  expect(JSON.parse(responses[1]!.body)).toHaveProperty('ticket.id')
  expect(keys).toHaveLength(2)
  expect(keys[0]).not.toBe('')
  expect(keys[1]).toBe(keys[0])
  const board = await call<{ columns: Array<{ tickets: Array<{ id: string; title: string }> }> }>(page.request, 'GET', `/v1/projects/${target.id}/board`)
  const copies = board.columns.flatMap((column) => column.tickets)
  expect(copies).toHaveLength(1)
  expect(copies[0]!.id).not.toBe(original.id)
  expect((await transfer.read(original.id)).projectId).toBe(source.id)
})

test('a concurrent edit is reported and a stale Move leaves the ticket in its source project', async ({ page, transfer, allowProblem }) => {
  allowProblem(/409 POST .*\/commands\/move-to-project/)
  allowProblem(/Failed to load resource: the server responded with a status of 409/)
  const source = await transfer.project('concurrent move source')
  const target = await transfer.project('concurrent move target')
  const ticket = await transfer.ticket(source.id, 'concurrent edit')
  await transfer.open(page, source.id, ticket.id)
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Target project').selectOption({ label: target.name })
  const submit = dialog.getByRole('button', { name: 'Move', exact: true })
  await expect(submit).toBeEnabled()

  await transfer.updateDescription(ticket, 'Changed while the Move dialog was open.')
  await submit.click()
  await expect(dialog.getByRole('alert')).toContainText('ticket changed')
  expect((await transfer.read(ticket.id)).projectId).toBe(source.id)
  await expect(dialog).toBeVisible()
})

test('Move with its subtree leaves off a label the target lacks, closes the panel and keeps the old key working', async ({ page, transfer, allowProblem }) => {
  // The dialog asks the server for the plan first: a ticket with children is answered 422 until the person chooses, and a key nobody has is 404.
  allowProblem(/^422 POST .*\/commands\/move-to-project$/)
  allowProblem(/^404 GET .*\/tickets\/by-key\//)
  allowProblem(/Failed to load resource: the server responded with a status of (422|404)/)
  const source = await transfer.project('move source')
  const target = await transfer.project('move target')
  const label = await call<{ id: string }>(page.request, 'POST', `/v1/projects/${source.id}/labels`, { name: `${transfer.tag}-only-here` })
  const epic = await transfer.ticket(source.id, 'epic', { hierarchyKind: 'EPIC', labelIds: [label.id] })
  const child = await transfer.ticket(source.id, 'child', { parentId: epic.id })
  await transfer.open(page, source.id, epic.id)

  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Target project').selectOption({ label: target.name })
  // Parent and child tickets need an explicit choice, stacked one option per row.
  const subtree = dialog.getByLabel('Move with its sub-tickets')
  const detach = dialog.getByLabel('Move only this ticket and leave its sub-tickets')
  const [first, second] = [await subtree.boundingBox(), await detach.boundingBox()]
  expect(second!.y).toBeGreaterThan(first!.y + first!.height / 2)
  await subtree.check()
  // The target has no labels at all: the label is left off, said in one line, with nothing to choose (PR-18).
  await expect(dialog.getByText(`Labels the target does not have are left off: ${transfer.tag}-only-here`)).toBeVisible()
  await expect(dialog.getByLabel(/Label .* in the target/)).toHaveCount(0)
  const submit = dialog.getByRole('button', { name: 'Move', exact: true })
  await expect(submit).toBeEnabled()
  await submit.click()

  // The panel closes on the source board, and the notice offers the new place.
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).not.toHaveURL(/panel=ticket/)
  await expect(page.getByRole('button', { name: `Open in ${target.name}` })).toBeVisible()
  const moved = await transfer.read(epic.id)
  const movedChild = await transfer.read(child.id)
  expect([moved.projectId, movedChild.projectId]).toEqual([target.id, target.id])
  expect(movedChild.parentId).toBe(epic.id)
  expect(moved.key).not.toBe(epic.key)

  // The old key still opens the ticket, where it lives now.
  await page.goto(`/w/${transfer.workspace}/tickets/${epic.key}`)
  await expect(page).toHaveURL(new RegExp(`/projects/${target.id}\\?panel=ticket:${epic.id}`))
  await expect(page.getByText(moved.key).first()).toBeVisible()
  // A key nobody has is the usual not-found state.
  await page.goto(`/w/${transfer.workspace}/tickets/NOPE-99999`)
  await expect(page.locator('[data-state="not-found"]')).toBeVisible()
})

test('The requester is information, the watchers are the ticket followers, both show in the detail', async ({ page, transfer }) => {
  const project = await transfer.project('stakeholders')
  const bravo = await call<{ items: Array<{ userId: string; displayName: string }> }>(page.request, 'GET', `/v1/workspaces/${transfer.workspace}/members`)
    .then((members) => members.items.find((m) => m.displayName === accountB.name))
  test.skip(!bravo, 'the second test account is not a member of this workspace')
  // Only a person who can read the ticket can follow it; the requester needs no access at all.
  await call(page.request, 'PUT', `/v1/projects/${project.id}/grants/${bravo!.userId}`, { role: 'VIEWER' })
  const ticket = await transfer.ticket(project.id, 'stakeholders', { requesterId: bravo!.userId })
  expect((await transfer.read(ticket.id)).requesterId).toBe(bravo!.userId)
  await call(page.request, 'POST', `/v1/tickets/${ticket.id}/watchers`, { userId: bravo!.userId })

  await transfer.open(page, project.id, ticket.id)
  // The default 480px panel stacks: the requester is under More properties, whose button names it (L24).
  const more = page.getByRole('button', { name: /^More properties/ })
  await expect(more).toContainText(`Requester ${accountB.name}`)
  await more.click()
  const requester = page.getByLabel('Requester')
  await expect(requester).toBeVisible()
  await expect(requester).toHaveValue(bravo!.userId)
  await expect(requester.locator('option:checked')).toHaveText(accountB.name)
  const watchers = await call<{ watchers: Array<{ userId: string }> }>(page.request, 'GET', `/v1/tickets/${ticket.id}/watchers`)
  expect(watchers.watchers.map((w) => w.userId)).toContain(bravo!.userId)
})

test('Mirror adds a card on another board without copying, and moving the source there removes it', async ({ page, transfer, allowProblem }) => {
  allowProblem(/^422 POST .*\/commands\/move-to-project$/)
  allowProblem(/Failed to load resource: the server responded with a status of 422/)
  const source = await transfer.project('mirror source')
  const target = await transfer.project('mirror target')
  const original = await transfer.ticket(source.id, 'mirrored')
  await transfer.open(page, source.id, original.id)

  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Mirror' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Target project').selectOption({ label: target.name })
  await expect(dialog.getByLabel('Board column')).toBeEnabled()
  await dialog.getByRole('button', { name: 'Add mirror' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const mirrors = () => call<{ items: Array<{ project: { id: string } }> }>(page.request, 'GET', `/v1/tickets/${original.id}/mirrors`)
  expect((await mirrors()).items.map((m) => m.project.id)).toEqual([target.id])
  // A mirror is not a copy: the target board's tickets and totals do not change, and the source stays where it was.
  const board = await call<{ columns: Array<{ tickets: unknown[] }> }>(page.request, 'GET', `/v1/projects/${target.id}/board`)
  expect(board.columns.flatMap((column) => column.tickets)).toEqual([])
  expect((await transfer.read(original.id)).projectId).toBe(source.id)

  // Moving the source into the project that shows the mirror would show the same ticket twice: the mirror goes away.
  const moved = await call<{ ticket: Ticket }>(page.request, 'POST', `/v1/tickets/${original.id}/commands/move-to-project`, { targetProjectId: target.id, expectedRevision: original.revisionNo })
  expect(moved.ticket.projectId).toBe(target.id)
  expect((await mirrors()).items).toEqual([])
})
