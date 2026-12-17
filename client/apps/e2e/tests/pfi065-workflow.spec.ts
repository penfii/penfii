import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, signedInContext } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

type State = { id: string; name: string; category: string }
type Definition = { version: number; mode: string; states: State[]; transitions: Array<Record<string, unknown> & { id: string; name: string }> }
type Ticket = { id: string; key: string; revisionNo: number }

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown, expected = 300): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, { method, headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(expected)
  return { status: response.status(), body: (text ? JSON.parse(text) : undefined) as T }
}

const test = watchedTest.extend<{
  wf: {
    request: APIRequestContext
    workspace: string
    projectId: string
    states: Record<'todo' | 'doing' | 'done', string>
    tag: string
    definition: () => Promise<Definition>
    apply: (transitions: unknown[], mode?: string) => Promise<Definition>
    ticket: (suffix: string) => Promise<Ticket>
  }
}>({
  wf: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-wf-${randomUUID().slice(0, 8)}`
    const project = await api.createProject(workspace, `${tag} project`)
    const read = async () => (await call<Definition>(request, 'GET', `/v1/projects/${project.id}/workflow`)).body
    const first = await read()
    const byCategory = (category: string) => first.states.find((state) => state.category === category)!.id
    const apply = async (transitions: unknown[], mode = 'FLEXIBLE') => {
      const current = await read()
      return (await call<Definition>(request, 'POST', `/v1/projects/${project.id}/workflow/apply`, {
        mode, expectedWorkflowVersion: current.version, acknowledgedWarnings: ['restriction_added', 'mode_tightened', 'transitions_removed', 'states_without_exit', 'mode_loosened', 'restriction_removed'], transitions,
      })).body
    }
    try {
      await provide({
        request, workspace, projectId: project.id, tag, definition: read, apply,
        states: { todo: byCategory('NOT_STARTED'), doing: byCategory('IN_PROGRESS'), done: byCategory('DONE') },
        ticket: async (suffix) => api.createTicket(project.id, `${tag} ${suffix}`),
      })
    } finally {
      // The API has no Project deletion: the uniquely named test Project stays. Tickets are moved to the trash.
      if (page.url() !== 'about:blank') await page.goto('about:blank')
      const board = await api.board(project.id)
      for (const ticket of board.columns.flatMap((column) => column.tickets)) {
        await request.fetch(`/v1/tickets/${ticket.id}/commands/trash`, { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, data: {} })
      }
      const logout = await request.post('/v1/session/logout', { headers })
      expect(logout.ok()).toBe(true)
    }
  },
})

test('the editor applies a transition and refuses a stale version with the latest definition', async ({ page, wf, allowProblem }) => {
  allowProblem(/409/)
  await page.goto(`/w/${wf.workspace}/projects/${wf.projectId}/workflow`)
  await expect(page.getByRole('heading', { name: 'Edit workflow' })).toBeVisible()
  // PFI-126: the editor opens on States; transitions are the second tab.
  await expect(page.getByRole('tab', { name: 'States', selected: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Transitions' }).click()
  await page.getByRole('button', { name: 'Add transition' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Begin work')
  await page.getByRole('button', { name: 'Validate and apply' }).click()
  const review = page.getByRole('dialog', { name: 'Check before applying' })
  await expect(review.getByText('1 added, 0 removed, 0 changed')).toBeVisible()
  // The effect text is one sentence: the states, not a stray ".:".
  await expect(review).not.toContainText('.:')
  await review.getByLabel('I have read this').check()
  await review.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(review).toBeHidden()
  expect((await wf.definition()).transitions.map((transition) => transition.name)).toEqual(['Begin work'])

  // Someone else applies first: the same editor, still on the old version, is refused and shown the latest.
  await page.getByRole('button', { name: 'Add transition' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Second change')
  const latest = await wf.definition()
  await wf.apply([...latest.transitions, { name: 'Finish', fromStatusId: wf.states.doing, toStatusId: wf.states.done }])
  await page.getByRole('button', { name: 'Validate and apply' }).click()
  const again = page.getByRole('dialog', { name: 'Check before applying' })
  await expect(again.getByText(/^Summary:/)).toBeVisible()
  // Effects found for this version are confirmed the same way as the first time.
  for (const box of await again.getByLabel('I have read this').all()) await box.check()
  await again.getByRole('button', { name: 'Apply', exact: true }).click()
  const conflict = page.getByRole('dialog', { name: 'Someone changed the workflow first' })
  await expect(conflict).toBeVisible()
  await expect(conflict).toContainText('Finish')
  await conflict.getByRole('button', { name: 'Keep my changes and continue' }).click()
  await expect(conflict).toBeHidden()
  // Nothing of the refused apply was written.
  expect((await wf.definition()).transitions.map((transition) => transition.name)).toEqual(['Begin work', 'Finish'])
})

test('a transition asks for input and a reason on a board drop and writes both with the move', async ({ page, wf, allowProblem }) => {
  allowProblem(/409|422/)
  const { transitions } = await wf.definition()
  expect(transitions).toEqual([])
  await wf.apply([
    { name: 'Start', fromStatusId: wf.states.todo, toStatusId: wf.states.doing },
    { name: 'Start with review notes', fromStatusId: wf.states.todo, toStatusId: wf.states.doing, rules: [{ kind: 'INPUT', fields: ['priority'], reason: true }] },
  ])
  const ticket = await wf.ticket('drop')
  await page.goto(`/w/${wf.workspace}/projects/${wf.projectId}/work`)
  const doing = page.getByRole('region', { name: 'In Progress' })
  await page.getByRole('region', { name: 'Todo' }).getByText(`${wf.tag} drop`).dragTo(doing)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('radio', { name: 'Start with review notes' })).toBeVisible()
  // While the dialog is open the card has not been put back.
  await expect(doing.getByText(`${wf.tag} drop`)).toBeVisible()
  await dialog.getByRole('radio', { name: 'Start with review notes' }).check()
  await dialog.getByRole('button', { name: 'Change' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Fill in the items marked * below')
  await expect(dialog.getByText('Priority', { exact: false }).first()).toBeVisible()
  await dialog.getByRole('combobox').selectOption('HIGH')
  await dialog.locator('textarea.md-textarea').fill('e2e reason')
  await dialog.getByRole('button', { name: 'Change' }).click()
  await expect(dialog).toBeHidden()
  await page.reload()
  await expect(page.getByRole('region', { name: 'In Progress' }).getByText(`${wf.tag} drop`)).toBeVisible()
  const saved = (await call<{ priority: string }>(wf.request, 'GET', `/v1/tickets/${ticket.id}`)).body
  expect(saved.priority).toBe('HIGH')
  // The reason is part of the status change's activity entry.
  const activity = (await call<unknown>(wf.request, 'GET', `/v1/tickets/${ticket.id}/activity`)).body
  expect(JSON.stringify(activity)).toContain('e2e reason')
})

test('a transition for named people refuses another person with its code and writes nothing', async ({ browser, watchPage, wf }) => {
  // Giving the second person a Project role ends their open user socket with a closing handshake (access changed); the shared
  // watcher does not count that normal close as a problem.
  const bravo = await signedInContext(browser, accountB.email, watchPage)
  try {
    const bravoId = (await call<{ id: string }>(bravo.context.request, 'GET', '/v1/me')).body.id
    const alphaId = (await call<{ id: string }>(wf.request, 'GET', '/v1/me')).body.id
    await call(wf.request, 'PUT', `/v1/projects/${wf.projectId}/grants/${bravoId}`, { role: 'EDITOR' })
    await wf.apply([{ name: 'Accept', fromStatusId: wf.states.todo, toStatusId: wf.states.done, rules: [{ kind: 'USERS', userIds: [alphaId] }] }])
    const ticket = await wf.ticket('restricted')
    const refused = await bravo.context.request.fetch(`/v1/tickets/${ticket.id}/commands/change-status`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, data: { expectedRevision: ticket.revisionNo, statusId: wf.states.done },
    })
    expect(refused.status()).toBe(403)
    expect((await refused.json()).code).toBe('transition_forbidden')
    // Not even the status is written, and the person who is named may do it.
    expect((await call<{ revisionNo: number }>(wf.request, 'GET', `/v1/tickets/${ticket.id}`)).body.revisionNo).toBe(ticket.revisionNo)
    await call(wf.request, 'POST', `/v1/tickets/${ticket.id}/commands/change-status`, { expectedRevision: ticket.revisionNo, statusId: wf.states.done })
  } finally {
    await bravo.context.close()
  }
})

test('a bulk status change refuses the ticket whose transition needs input and changes the other', async ({ wf }) => {
  await wf.apply([{ name: 'Close', fromStatusId: wf.states.todo, toStatusId: wf.states.done, rules: [{ kind: 'INPUT', fields: ['assignee'] }] }])
  const me = (await call<{ id: string }>(wf.request, 'GET', '/v1/me')).body.id
  const missing = await wf.ticket('bulk-a')
  // This one has an assignee already: an existing value satisfies the input, so nothing is asked.
  const assigned = (await call<Ticket>(wf.request, 'POST', `/v1/projects/${wf.projectId}/tickets`, { title: `${wf.tag} bulk-b`, assigneeId: me })).body
  const result = await call<{ failed: number; items: Array<{ id?: string; ticketId?: string; code?: string }> }>(wf.request, 'POST', `/v1/workspaces/${wf.workspace}/tickets/bulk`, {
    ticketIds: [missing.id, assigned.id], change: { type: 'STATUS', statusId: wf.states.done },
  })
  expect(result.body.failed).toBe(1)
  expect(result.body.items.filter((item) => item.code === 'transition_input_required')).toHaveLength(1)
  expect((await call<{ statusId: string }>(wf.request, 'GET', `/v1/tickets/${missing.id}`)).body.statusId).toBe(wf.states.todo)
  expect((await call<{ statusId: string }>(wf.request, 'GET', `/v1/tickets/${assigned.id}`)).body.statusId).toBe(wf.states.done)
})
