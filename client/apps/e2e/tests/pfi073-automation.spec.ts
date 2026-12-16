import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { Api, apiAs, signedInContext } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

type Rule = { id: string; state: string; suspendedReason: string | null; activeVersionNo: number | null }
type Run = { id: string; state: string; stateReason: string | null; targetTicketKey: string | null }
type Validation = { valid: boolean; scopeHash: string }

const headers = { 'x-penfii-client': '1' }

async function fetchJson<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown, ok: (status: number) => boolean = (status) => status < 300): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, { method, headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(ok(response.status()), `${method} ${path}: ${text}`).toBe(true)
  return { status: response.status(), body: (text ? JSON.parse(text) : undefined) as T }
}
const call = async <T = void>(request: APIRequestContext, method: string, path: string, data?: unknown) => (await fetchJson<T>(request, method, path, data)).body

// The run worker looks for queued runs every 10 seconds when idle, so a run is waited for in that unit, not in machine speed.
const RUN_WAIT = { timeout: 45_000, intervals: [500] }

const test = watchedTest.extend<{
  auto: {
    request: APIRequestContext
    api: Api
    workspace: string
    meId: string
    tag: string
    project: (suffix: string) => Promise<{ id: string; name: string; states: string[] }>
    ticket: (projectId: string, suffix: string) => Promise<{ id: string; key: string; revisionNo: number; title: string }>
    rule: (as: APIRequestContext, projectId: string, name: string, text: string, eventKind?: string, filter?: Record<string, unknown>) => Promise<Rule>
    move: (ticket: { id: string; revisionNo: number }, projectId: string, to: number) => Promise<void>
    track: (path: string, method?: 'DELETE' | 'POST') => void
    defer: (cleanup: () => Promise<void>) => void
    runs: (ruleId: string) => Promise<Run[]>
    comments: (ticketId: string) => Promise<string>
  }
}>({
  auto: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-auto-${randomUUID().slice(0, 8)}`
    const cleanup = new Map<string, 'DELETE' | 'POST'>()
    const deferred: Array<() => Promise<void>> = []
    const project = async (suffix: string) => {
      const name = `${tag} ${suffix}`
      const created = await api.createProject(workspace, name)
      const board = await api.board(created.id)
      return { id: created.id, name, states: board.columns.map((column) => column.stateId) }
    }
    const ticket = async (projectId: string, suffix: string) => {
      const title = `${tag} ${suffix}`
      const created = await api.createTicket(projectId, title)
      cleanup.set(`/v1/tickets/${created.id}/commands/trash`, 'POST')
      return { ...created, title }
    }
    const rule = async (as: APIRequestContext, projectId: string, name: string, text: string, eventKind = 'ticket.status_changed', filter?: Record<string, unknown>) => {
      const definition = {
        schema: 1,
        trigger: { kind: 'EVENT', eventKind, ...(filter ? { filter } : {}) },
        branchMode: 'IF_ELSE',
        branches: [{ name: '', actions: [{ kind: 'comment', params: { text } }] }],
        scope: { projectIds: [projectId], channelIds: [], disclosureChannelIds: [] },
        settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
      }
      const created = await call<Rule>(as, 'POST', '/v1/automation/rules', { workspaceId: workspace, scopeKind: 'PROJECT', projectId, name, definition })
      cleanup.set(`/v1/automation/rules/${created.id}`, 'DELETE')
      const check = await call<Validation>(as, 'POST', `/v1/automation/rules/${created.id}/validate`, {})
      expect(check.valid).toBe(true)
      return call<Rule>(as, 'POST', `/v1/automation/rules/${created.id}/activate`, { confirmScopeHash: check.scopeHash })
    }
    const move = async (item: { id: string; revisionNo: number }, projectId: string, to: number) => {
      const board = await api.board(projectId)
      await api.moveTicket(item.id, board.columns[to].stateId, (await api.ticket(item.id)).revisionNo)
    }
    const runs = async (ruleId: string) => (await call<{ runs: Run[] }>(request, 'GET', `/v1/automation/rules/${ruleId}/runs?limit=50`)).runs
    const comments = async (ticketId: string) => JSON.stringify(await call(request, 'GET', `/v1/tickets/${ticketId}/comments`))
    try {
      await provide({ request, api, workspace, meId: (await api.me()).id, tag, project, ticket, rule, move, track: (path, method = 'DELETE') => { cleanup.set(path, method) }, defer: (cleanup) => { deferred.push(cleanup) }, runs, comments })
    } finally {
      // The API has no Project deletion: only uniquely named test Projects remain.
      const failures: string[] = []
      for (const cleanup of [...deferred].reverse()) {
        try { await cleanup() } catch (error) { failures.push(`deferred cleanup: ${String(error)}`) }
      }
      for (const [path, method] of [...cleanup].reverse()) {
        const response = await request.fetch(path, { method, headers })
        if (!response.ok()) failures.push(`${method} ${path}: ${await response.text()}`)
      }
      // No logout: the page shares this session (page.request) and is still open, so its next refresh would ask /v1/me with a
      // session ended on purpose and the watcher would report that 401. The browser context, and its cookie, go away with the test.
      expect(failures, 'test data cleanup').toEqual([])
    }
  },
})

test('an admin builds a rule, validates, activates it, and sees the run and its comment', async ({ page, auto }) => {
  const project = await auto.project('builder')
  const ticket = await auto.ticket(project.id, 'watched')
  const text = `${auto.tag} automatic note`
  const ruleName = `${auto.tag} comment on status change`

  await page.goto(`/w/${auto.workspace}/automation`)
  await page.getByRole('button', { name: 'New rule' }).click()
  const dialog = page.getByRole('dialog', { name: 'New rule' })
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(ruleName)
  await dialog.getByRole('combobox', { name: /^Project/ }).selectOption({ label: project.name })
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(page).toHaveURL(/\/automation\/[0-9a-f-]{36}$/)
  const ruleId = page.url().split('/').pop()!
  auto.track(`/v1/automation/rules/${ruleId}`)
  await expect(page.getByRole('heading', { name: ruleName })).toBeVisible()

  // A new rule starts blank (PR-20): Activate waits until it says when it runs and what it does.
  await expect(page.locator('.automation-sentence')).toHaveText('Choose when the rule runs, then what it does.')
  await expect(page.getByRole('button', { name: 'Activate', exact: true })).toBeDisabled()
  // The rule under test: When status changes, no condition, Then one comment.
  await page.getByRole('combobox', { name: /^Event/ }).selectOption({ label: 'status changes' })
  await expect(page.locator('.automation-sentence')).toContainText('When status changes')
  await expect(page.locator('.automation-sentence')).toContainText('no condition')
  await page.getByRole('tab', { name: 'Then' }).click()
  await page.getByRole('button', { name: 'Add action' }).click()
  await page.getByRole('textbox', { name: /^Text/ }).fill(text)
  // A new text action is Markdown (PFI-106); variable values are still written literally.
  await expect(page.getByLabel('Text format')).toHaveValue('markdown')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible()
  await page.getByRole('button', { name: 'Validate' }).click()
  await expect(page.getByText('No problems found.')).toBeVisible()

  await page.getByRole('button', { name: 'Activate', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: 'Confirm what you approve' })
  await expect(confirm).toContainText('1 project(s)')
  await confirm.getByRole('button', { name: 'Approve this scope and activate' }).click()
  await expect(page.getByText('Activated.')).toBeVisible()
  await expect(page.locator('.automation-builder-head').getByText('Active', { exact: true })).toBeVisible()

  // Preview judges the saved draft against a ticket and changes nothing.
  // Ticket writes are independent of search indexing; wait for the search contract before opening the picker.
  const query = new URLSearchParams({ q: ticket.key, kind: 'ticket', limit: '8' })
  await expect.poll(async () => {
    const results = await call<{ results: Array<{ id: string }> }>(auto.request, 'GET', `/v1/workspaces/${auto.workspace}/search?${query}`)
    return results.results.some((result) => result.id === ticket.id)
  }, { timeout: 45_000, intervals: [500] }).toBe(true)
  await page.getByRole('tab', { name: 'Preview' }).click()
  const ticketSearch = page.getByRole('textbox', { name: 'Find a ticket' })
  await ticketSearch.fill(ticket.key)
  await page.locator('.automation-rules').getByRole('button', { name: ticket.title, exact: true }).click()
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(page.locator('.automation-preview')).toContainText('These actions would run')
  await expect(page.locator('.automation-preview')).toContainText(ticket.key)
  expect(await auto.comments(ticket.id)).not.toContain(text)

  // A status change runs it: History shows Succeeded and the ticket carries the comment.
  await auto.move(ticket, project.id, 1)
  await expect.poll(async () => (await auto.runs(ruleId)).map((run) => run.state), RUN_WAIT).toEqual(['SUCCEEDED'])
  await page.getByRole('tab', { name: 'History' }).click()
  const row = page.locator('.automation-rules li').filter({ hasText: ticket.key })
  await expect(row.getByText('Succeeded', { exact: true })).toBeVisible()
  await row.getByRole('button', { name: 'Steps' }).click()
  await expect(row.locator('.automation-run-steps')).toContainText('Add a comment')
  await expect(row.locator('.automation-run-steps')).toContainText('Succeeded')
  expect(await auto.comments(ticket.id)).toContain(text)
})

test('an automation status action reaches another live board, the Plan, and project status counts', async ({ auto, browser, watchPage }) => {
  const project = await auto.project('live status action')
  const ticket = await auto.ticket(project.id, 'status changed by rule')
  const columns = (await auto.api.board(project.id)).columns
  const activeStatus = columns[1]!.stateId
  const doneStatus = columns[2]!.stateId
  const doneName = columns[2]!.name

  const sprintName = `${auto.tag} live plan`
  const sprint = await auto.api.createSprint(project.id, sprintName, new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10))
  await call(auto.request, 'POST', `/v1/tickets/${ticket.id}/commands/assign-sprint`, { sprintId: sprint.id })
  const memberEmail = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
  const member = await apiAs(auto.request, memberEmail)
  const grant = `/v1/projects/${project.id}/grants/${(await member.me()).id}`
  await apiAs(auto.request, accountA.email)
  await call(auto.request, 'PUT', grant, { role: 'EDITOR' })
  auto.track(grant)

  const definition = {
    schema: 1,
    trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed', filter: { field: 'status', operator: 'changedTo', value: activeStatus } },
    branchMode: 'IF_ELSE',
    branches: [{ name: '', actions: [{ kind: 'change_status', params: { statusId: doneStatus } }] }],
    scope: { projectIds: [project.id], channelIds: [], disclosureChannelIds: [] },
    settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
  }
  const created = await call<Rule>(auto.request, 'POST', '/v1/automation/rules', { workspaceId: auto.workspace, scopeKind: 'PROJECT', projectId: project.id, name: `${auto.tag} live status`, definition })
  auto.track(`/v1/automation/rules/${created.id}`)
  const validation = await call<Validation>(auto.request, 'POST', `/v1/automation/rules/${created.id}/validate`, {})
  expect(validation.valid).toBe(true)
  await call<Rule>(auto.request, 'POST', `/v1/automation/rules/${created.id}/activate`, { confirmScopeHash: validation.scopeHash })

  const { context, page: boardPage } = await signedInContext(browser, memberEmail, watchPage)
  const planPage = await context.newPage()
  watchPage(planPage)
  const statsPage = await context.newPage()
  watchPage(statsPage)
  try {
    const workUrl = `/w/${auto.workspace}/projects/${project.id}/work?layout=table`
    await boardPage.goto(workUrl)
    const card = boardPage.locator(`tr[data-ticket-id="${ticket.id}"]`)
    await expect(card.locator('.col-state')).not.toContainText(doneName)

    await planPage.goto(`/w/${auto.workspace}/projects/${project.id}/planning`)
    const sprintCard = planPage.locator('.sprint-card').filter({ hasText: sprintName })
    await sprintCard.getByRole('button', { name: 'Show tickets' }).click()
    const planRow = sprintCard.locator(`[data-ticket-id="${ticket.id}"]`)
    await expect(planRow).toBeVisible()
    await expect(planRow.locator('.state-chip')).not.toHaveText(doneName)

    await statsPage.goto(`/w/${auto.workspace}/projects/${project.id}`)
    const summary = statsPage.getByRole('region', { name: 'Project status' })
    await expect(summary).toContainText('Tickets: 1')
    await expect(summary).toContainText('Done 0')

    await auto.move(ticket, project.id, 1)
    await expect.poll(async () => (await auto.runs(created.id)).map((run) => run.state), RUN_WAIT).toEqual(['SUCCEEDED'])

    // Confirm the action changed persisted state independently of the live feed.
    await expect.poll(async () => {
      const board = await auto.api.board(project.id)
      return board.columns.find((column) => column.stateId === doneStatus)?.tickets.some((item) => item.id === ticket.id) ?? false
    }, RUN_WAIT).toBe(true)

    // All already-open views must consume the action without a reload.
    await expect.poll(async () => ({
      board: await card.locator('.col-state').innerText(),
      plan: await planRow.locator('.state-chip').innerText(),
      stats: await summary.innerText(),
    })).toEqual({ board: doneName, plan: doneName, stats: expect.stringContaining('Done 1') })

    const counts = await call<{ distribution: { total: number; notStarted: number; inProgress: number; done: number; canceled: number } }>(auto.request, 'GET', `/v1/projects/${project.id}/status-summary`)
    expect(counts.distribution).toEqual({ total: 1, notStarted: 0, inProgress: 0, done: 1, canceled: 0 })
  } finally {
    await context.close()
  }
})

test('Copy, Move and Mirror events run scoped automation with hidden requester data intact', async ({ page, auto }) => {
  test.setTimeout(120_000)
  const sourceProject = await auto.project('combined source')
  const copiedProject = await auto.project('combined copy target')
  const movedProject = await auto.project('combined move target')
  const mirrorProject = await auto.project('combined mirror target')
  const source = await auto.ticket(sourceProject.id, 'combined source')
  const members = await call<{ items: Array<{ userId: string; displayName: string }> }>(auto.request, 'GET', `/v1/workspaces/${auto.workspace}/members`)
  const requesterId = members.items.find((item) => item.displayName === accountB.name)!.userId
  await call(auto.request, 'PATCH', `/v1/tickets/${source.id}`, { expectedRevision: source.revisionNo, requesterId })
  const sourceWatchers = await call<{ watchers: Array<{ userId: string }> }>(auto.request, 'GET', `/v1/tickets/${source.id}/watchers`)
  expect(sourceWatchers.watchers.map((watcher) => watcher.userId)).not.toContain(requesterId)

  const settingsPath = `/v1/workspaces/${auto.workspace}/ticket-field-settings`
  const settings = await call<{ version: number; groups: Array<{ key: string; fields: Array<{ key: string; visible: boolean }> }> }>(auto.request, 'GET', settingsPath)
  auto.defer(async () => {
    const latest = await call<typeof settings>(auto.request, 'GET', settingsPath)
    await call(auto.request, 'PUT', settingsPath, { expectedVersion: latest.version, groups: settings.groups.map((group) => ({ key: group.key, fields: group.fields.map(({ key, visible }) => ({ key, visible })) })) })
  })
  const groups = settings.groups.map((group) => ({
    key: group.key,
    fields: group.fields.map((field) => ({ key: field.key, visible: field.key === 'requester' ? false : field.visible })),
  }))
  await call(auto.request, 'PUT', settingsPath, { expectedVersion: settings.version, groups })
  expect((await call<{ requesterId: string }>(auto.request, 'GET', `/v1/tickets/${source.id}`)).requesterId).toBe(requesterId)

  // Build and activate the Copy rule through the real editor UI.
  const copiedRuleName = `${auto.tag} copy event`
  const copyText = `${auto.tag} copied by automation`
  await page.goto(`/w/${auto.workspace}/automation`)
  await page.getByRole('button', { name: 'New rule' }).click()
  const create = page.getByRole('dialog', { name: 'New rule' })
  await create.getByRole('textbox', { name: /^Name/ }).fill(copiedRuleName)
  await create.getByRole('combobox', { name: /^Project/ }).selectOption({ label: copiedProject.name })
  const creating = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/v1/automation/rules')
  await create.getByRole('button', { name: 'Create' }).click()
  const copyRuleId = (await (await creating).json() as { id: string }).id
  auto.track(`/v1/automation/rules/${copyRuleId}`)
  await page.getByRole('combobox', { name: 'Event' }).selectOption('ticket.copied')
  await page.getByRole('tab', { name: 'Then' }).click()
  // A new rule starts with no action (PR-20).
  await page.getByRole('button', { name: 'Add action' }).click()
  await page.getByRole('textbox', { name: /^Text/ }).fill(copyText)
  await page.getByRole('button', { name: 'Save draft' }).click()
  await page.getByRole('button', { name: 'Validate' }).click()
  await expect(page.getByText('No problems found.')).toBeVisible()
  await page.getByRole('button', { name: 'Activate', exact: true }).click()
  const approval = page.getByRole('dialog', { name: 'Confirm what you approve' })
  await approval.getByRole('button', { name: 'Approve this scope and activate' }).click()
  await expect(page.getByText('Activated.')).toBeVisible()

  const moveText = `${auto.tag} moved by automation`
  const movedRule = await auto.rule(auto.request, movedProject.id, `${auto.tag} move event`, moveText, 'ticket.project_moved')
  const mirrorText = `${auto.tag} mirror by automation`
  // A mirror event targets its source ticket, so automation approval is scoped
  // to that source ticket's project even though the Mirror card is elsewhere.
  const mirroredRule = await auto.rule(auto.request, sourceProject.id, `${auto.tag} mirror event`, mirrorText, 'ticket.mirror_added')

  await page.goto(`/w/${auto.workspace}/projects/${sourceProject.id}?panel=ticket:${source.id}`)
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Copy' }).click()
  const copyDialog = page.getByRole('dialog')
  await copyDialog.getByLabel('Target Project').selectOption({ label: copiedProject.name })
  await copyDialog.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`panel=ticket(?::|%3A)(?!${source.id})`))
  const copyBoard = await auto.api.board(copiedProject.id)
  const copiedId = copyBoard.columns.flatMap((column) => column.tickets).find((item) => item.title === source.title)!.id
  const copied = await call<{ id: string; key: string; requesterId: string }>(auto.request, 'GET', `/v1/tickets/${copiedId}`)
  expect(copied.requesterId).toBe(auto.meId)
  const copiedWatchers = await call<{ watchers: Array<{ userId: string }> }>(auto.request, 'GET', `/v1/tickets/${copiedId}/watchers`)
  expect(copiedWatchers.watchers.map((watcher) => watcher.userId)).not.toContain(requesterId)
  await expect.poll(async () => (await auto.runs(copyRuleId)).map((run) => run.state), RUN_WAIT).toEqual(['SUCCEEDED'])
  expect(await auto.comments(copiedId)).toContain(copyText)

  const moveBoard = await auto.api.board(movedProject.id)
  await call(auto.request, 'POST', `/v1/tickets/${copiedId}/commands/move-to-project`, {
    targetProjectId: movedProject.id, expectedRevision: (await call<{ revisionNo: number }>(auto.request, 'GET', `/v1/tickets/${copiedId}`)).revisionNo,
    statusId: moveBoard.columns[0]!.stateId,
  })
  await expect.poll(async () => (await auto.runs(movedRule.id)).map((run) => run.state), RUN_WAIT).toEqual(['SUCCEEDED'])
  const moved = await call<{ projectId: string; requesterId: string }>(auto.request, 'GET', `/v1/tickets/${copiedId}`)
  expect(moved).toMatchObject({ projectId: movedProject.id, requesterId: auto.meId })
  expect(await auto.comments(copiedId)).toContain(moveText)

  const mirrorBoard = await auto.api.board(mirrorProject.id)
  await call(auto.request, 'POST', `/v1/tickets/${source.id}/mirrors`, { projectId: mirrorProject.id, statusId: mirrorBoard.columns[0]!.stateId })
  await expect.poll(async () => (await auto.runs(mirroredRule.id)).map((run) => run.state), RUN_WAIT).toEqual(['SUCCEEDED'])
  const mirrors = await call<{ items: Array<{ project: { id: string } }> }>(auto.request, 'GET', `/v1/tickets/${source.id}/mirrors`)
  expect(mirrors.items.map((item) => item.project.id)).toContain(mirrorProject.id)
  expect((await auto.api.board(mirrorProject.id)).columns.flatMap((column) => column.tickets)).toHaveLength(0)
  const search = new URLSearchParams({ q: source.key, kind: 'ticket', limit: '20' })
  await expect.poll(async () => (await call<{ results: Array<{ id: string }> }>(auto.request, 'GET', `/v1/workspaces/${auto.workspace}/search?${search}`)).results.map((item) => item.id), { timeout: 45_000, intervals: [500] }).toContain(source.id)
})

test('disabling a rule leaves nothing queued, undoes nothing, and stops new runs', async ({ page, auto }) => {
  test.setTimeout(120_000)
  const project = await auto.project('disable')
  const text = `${auto.tag} disable note`
  const rule = await auto.rule(auto.request, project.id, `${auto.tag} disable`, text)
  const tickets = await Promise.all(Array.from({ length: 12 }, (_, index) => auto.ticket(project.id, `burst ${index}`)))

  await page.goto(`/w/${auto.workspace}/automation/${rule.id}`)
  await expect(page.locator('.automation-builder-head').getByText('Active', { exact: true })).toBeVisible()
  // Twelve changes at once; Disable as soon as the first run exists: what has not started is canceled, what ran stays.
  // (How many are still queued then is timing; the invariants checked below hold either way.)
  const moving = Promise.all(tickets.map((ticket) => auto.move(ticket, project.id, 1)))
  await expect.poll(async () => (await auto.runs(rule.id)).length, { intervals: [50], timeout: 45_000 }).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Disable' }).click()
  await moving
  await expect(page.locator('.automation-builder-head').getByText('Disabled', { exact: true })).toBeVisible()
  const settled = async () => (await auto.runs(rule.id)).filter((run) => run.state === 'QUEUED' || run.state === 'RUNNING').length
  await expect.poll(settled, RUN_WAIT).toBe(0)

  const runs = await auto.runs(rule.id)
  expect(runs.length).toBeGreaterThan(0)
  expect(runs.length).toBeLessThanOrEqual(tickets.length)
  for (const run of runs) {
    expect(['SUCCEEDED', 'CANCELED']).toContain(run.state)
    if (run.state === 'CANCELED') expect(run.stateReason).toBe('rule_disabled')
  }
  // The invariant that does not depend on timing: a canceled run left no comment, a succeeded one did.
  for (const ticket of tickets) {
    const run = runs.find((item) => item.targetTicketKey === ticket.key)
    const has = (await auto.comments(ticket.id)).includes(text)
    expect(has, `${ticket.key} ${run?.state ?? 'no run'}`).toBe(run?.state === 'SUCCEEDED')
  }

  await page.getByRole('tab', { name: 'History' }).click()
  const canceled = runs.filter((run) => run.state === 'CANCELED').length
  await expect(page.locator('.automation-rules li').getByText('Canceled', { exact: true })).toHaveCount(canceled)

  // Disabled: another change adds no run.
  const before = (await auto.runs(rule.id)).length
  const fresh = await auto.ticket(project.id, 'after disable')
  await auto.move(fresh, project.id, 1)
  await page.waitForTimeout(12_000)
  expect((await auto.runs(rule.id)).length).toBe(before)
  expect(await auto.comments(fresh.id)).not.toContain(text)
})

test('a second account without rights neither sees nor edits an admin rule', async ({ auto, browser, watchPage }) => {
  const memberEmail = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
  const { context, page: other } = await signedInContext(browser, memberEmail, watchPage)
  try {
    const project = await auto.project('private rules')
    const name = `${auto.tag} admin only`
    const rule = await auto.rule(auto.request, project.id, name, 'never seen')
    const guest = other.request
    const listed = await call<{ rules: Array<{ id: string; name: string }> }>(guest, 'GET', `/v1/workspaces/${auto.workspace}/automation/rules`)
    expect(listed.rules.map((item) => item.id)).not.toContain(rule.id)
    for (const [method, path, data] of [
      ['GET', `/v1/automation/rules/${rule.id}`, undefined],
      ['PATCH', `/v1/automation/rules/${rule.id}`, { name: 'hijack' }],
      ['POST', `/v1/automation/rules/${rule.id}/deactivate`, {}],
      ['POST', `/v1/automation/rules/${rule.id}/validate`, {}],
      ['GET', `/v1/automation/rules/${rule.id}/runs`, undefined],
      ['DELETE', `/v1/automation/rules/${rule.id}`, undefined],
    ] as const) {
      const { status } = await fetchJson(guest, method, path, data, (code) => code >= 400)
      expect([403, 404], `${method} ${path}`).toContain(status)
    }
    // Nothing changed for the admin.
    const intact = await call<Rule & { name: string }>(auto.request, 'GET', `/v1/automation/rules/${rule.id}`)
    expect(intact.state).toBe('ACTIVE')
    expect(intact.name).toBe(name)

    await other.goto(`/w/${auto.workspace}/automation`)
    await expect(other.getByRole('heading', { name: 'Automation' })).toBeVisible()
    await expect(other.getByText(name)).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('losing the approver\'s authority suspends the rule and nothing runs after that', async ({ page, auto, browser, watchPage }) => {
  // Each role change of the approver ends their open user socket with a closing handshake; the page opens it again.
  // The approval sweep runs once a minute.
  test.setTimeout(180_000)
  const memberEmail = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
  const { context, page: approver } = await signedInContext(browser, memberEmail, watchPage)
  try {
    const project = await auto.project('approval')
    const me = await new Api(approver.request).me()
    const grant = `/v1/projects/${project.id}/grants/${me.id}`
    await call(auto.request, 'PUT', grant, { role: 'ADMIN' })
    auto.track(grant)
    const text = `${auto.tag} approver note`
    // The second account is a Project admin, so it may approve a rule for this Project.
    const rule = await auto.rule(approver.request, project.id, `${auto.tag} approved by B`, text)
    expect(rule.state).toBe('ACTIVE')
    const ticket = await auto.ticket(project.id, 'before loss')
    await auto.move(ticket, project.id, 1)
    await expect.poll(async () => (await auto.runs(rule.id)).map((run) => run.state), RUN_WAIT).toEqual(['SUCCEEDED'])

    // The role change goes through the API: the approver is no longer a Project admin.
    await call(auto.request, 'PUT', grant, { role: 'VIEWER' })
    await expect.poll(async () => (await call<Rule>(auto.request, 'GET', `/v1/automation/rules/${rule.id}`)).state, { timeout: 120_000, intervals: [2_000] }).toBe('SUSPENDED')
    const suspended = await call<Rule>(auto.request, 'GET', `/v1/automation/rules/${rule.id}`)
    expect(suspended.suspendedReason).toBe('APPROVAL_LOST')

    await page.goto(`/w/${auto.workspace}/automation/${rule.id}`)
    await expect(page.getByRole('alert').filter({ hasText: 'Stopped: the approver lost the authority' })).toBeVisible()
    await expect(page.locator('.automation-builder-head').getByText('Suspended', { exact: true })).toBeVisible()
    await page.goto(`/w/${auto.workspace}/automation?state=SUSPENDED`)
    await expect(page.locator('.automation-rule').filter({ hasText: `${auto.tag} approved by B` })).toContainText('Stopped: the approver lost the authority')

    // A change now runs nothing.
    const after = await auto.ticket(project.id, 'after loss')
    await auto.move(after, project.id, 1)
    await page.waitForTimeout(12_000)
    expect((await auto.runs(rule.id)).length).toBe(1)
    expect(await auto.comments(after.id)).not.toContain(text)
  } finally {
    await context.close()
  }
})
