import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// v0.6.1 (work): the workflow editor, ticket templates, adding existing tickets as children and label groups, in a real
// browser against a disposable stack. Data is made through the API with a name that starts with e2e-.

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

test('PFI-126: from the Board into the editor, rename a state, add a transition, and back to the same Board', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-wf-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, `${tag} project`)
  // A ticket in "In Progress", a state that is neither the start state nor the last of its meaning.
  const first = await api.createTicket(project.id, `${tag} in progress`)
  const states = (await call<{ states: Array<{ id: string; name: string }> }>(request, 'GET', `/v1/projects/${project.id}/workflow`)).states
  const progress = states.find((state) => state.name === 'In Progress')
  expect(progress, 'the default workflow has an In Progress state').toBeTruthy()
  await call(request, 'POST', `/v1/tickets/${first.id}/commands/change-status`, { expectedRevision: first.revisionNo, statusId: progress?.id })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work?d=1&q=zzz-none`)
  await page.locator('.view-bar-fixed').getByRole('button', { name: 'Workflow' }).click()
  await page.locator('.workflow-panel').getByRole('link', { name: /Edit workflow/ }).click()
  await expect(page.getByRole('tab', { name: 'States', selected: true })).toBeVisible()
  await expect(page.getByText(/State changes take effect as soon as you save them/)).toBeVisible()

  // A state rename is one immediate command.
  await page.getByRole('button', { name: /^Select state Todo/ }).click()
  await page.getByRole('textbox', { name: 'Name of Todo' }).fill(`${tag} Backlog`)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('button', { name: new RegExp(`^Select state ${tag} Backlog`) })).toBeVisible()
  // A state that holds a ticket cannot be deleted, and the link names that state itself (the search takes a state id).
  await page.getByRole('button', { name: /^Select state In Progress/ }).click()
  await expect(page.getByRole('button', { name: 'Delete In Progress' })).toBeDisabled()
  await expect(page.getByRole('link', { name: 'View tickets in this state' })).toHaveAttribute('href', new RegExp(`/search\\?tab=ticket&state=${progress?.id}$`))
  const flow = await call<{ states: Array<{ name: string }> }>(request, 'GET', `/v1/projects/${project.id}/workflow`)
  expect(flow.states.map((state) => state.name)).toContain(`${tag} Backlog`)

  // A transition is a draft, applied after the review.
  await page.getByRole('tab', { name: 'Transitions' }).click()
  await page.getByRole('button', { name: 'Add transition' }).click()
  await page.getByRole('button', { name: 'Validate and apply' }).click()
  const review = page.getByRole('dialog', { name: 'Check before applying' })
  await review.getByLabel('I have read this').check({ timeout: 2000 }).catch(() => undefined)
  await review.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(review).toBeHidden()

  // A state added in the editor is a column on the Board it returns to, with the search kept.
  await page.getByRole('tab', { name: 'States' }).click()
  await page.getByRole('textbox', { name: 'State name' }).fill(`${tag} Review`)
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByRole('button', { name: new RegExp(`^Select state ${tag} Review`) })).toBeVisible()
  await page.getByRole('link', { name: /Back/ }).click()
  await expect(page).toHaveURL(/q=zzz-none/)
  await expect(page.getByRole('region', { name: `${tag} Review` })).toBeVisible()
  await page.goto('about:blank')
})

test('PFI-150: a template fills the create form once, never over what was typed, and the default is applied on a fresh form', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-tpl-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, `${tag} project`)
  await call(request, 'POST', `/v1/projects/${project.id}/ticket-templates`, { name: `${tag} Bug`, summary: 'Steps and expected', title: '[Bug] ', descriptionMd: '## Steps', priority: 'HIGH', isDefault: false })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work`)
  await page.getByRole('button', { name: /Create ticket/ }).first().click()
  const panel = page.getByRole('complementary', { name: 'Create ticket' })
  await panel.getByRole('textbox', { name: /^Title\b/ }).fill('Mine')
  await panel.getByRole('button', { name: /^Ticket template/ }).click()
  await page.getByRole('option', { name: new RegExp(`${tag} Bug`) }).click()
  await expect(panel.getByText(`Applied the template '${tag} Bug'.`)).toBeVisible()
  await expect(panel.getByRole('textbox', { name: /^Title\b/ })).toHaveValue('Mine')
  await expect(panel.getByRole('combobox', { name: 'Priority' })).toHaveValue('HIGH')
  await page.goto('about:blank')
})

test('PFI-150 x PFI-148: Quick jump lists the Project\'s templates, default first, and opens the create form with the one chosen', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-qj-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, `${tag} project`)
  await call(request, 'POST', `/v1/projects/${project.id}/ticket-templates`, { name: `${tag} Bug`, title: '[Bug] ', isDefault: false })
  await call(request, 'POST', `/v1/projects/${project.id}/ticket-templates`, { name: `${tag} Plain`, title: '[Plain] ', isDefault: true })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work`)
  await page.getByRole('button', { name: /Open quick jump/ }).click()
  const actions = page.getByRole('option', { name: /New Ticket from the template/ })
  await expect(actions).toHaveCount(2)
  await expect(actions.nth(0)).toContainText(`${tag} Plain`)
  await expect(actions.nth(0)).toContainText('Default template')
  await expect(actions.nth(1)).toContainText(`${tag} Bug`)
  await actions.nth(1).locator('button').click()
  const panel = page.getByRole('complementary', { name: 'Create ticket' })
  await expect(panel.getByText(`Applied the template '${tag} Bug'.`)).toBeVisible()
  await expect(panel.getByRole('textbox', { name: /^Title\b/ })).toHaveValue('[Bug] ')
  await expect(panel.getByText(/Applied the default template/)).toHaveCount(0)
  await page.waitForLoadState('networkidle')
  await page.goto('about:blank')
})

test('PFI-168: an existing task is added as a child of an Epic from its panel', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-child-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, `${tag} project`)
  const epic = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `${tag} epic`, hierarchyKind: 'EPIC' })
  const task = await api.createTicket(project.id, `${tag} loose task`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${epic.id}`)
  await page.getByRole('button', { name: 'Add existing task' }).click()
  const finder = page.getByRole('dialog', { name: 'Add existing task' })
  await finder.getByRole('searchbox').fill(`${tag} loose`)
  await finder.getByRole('button', { name: new RegExp(`${tag} loose task`) }).click()
  await expect.poll(async () => (await call<{ parentId: string | null }>(request, 'GET', `/v1/tickets/${task.id}`)).parentId).toBe(epic.id)
  // The panel lists the new child and the reads that follow the change are done before the page is left.
  await expect(page.getByRole('complementary', { name: 'Ticket detail' }).locator('.child-title', { hasText: `${tag} loose task` })).toBeVisible()
  await page.waitForLoadState('networkidle')
  await page.goto('about:blank')
})

test('PFI-169: the label picker shows a section per group, and a choose-one group replaces its label', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-lg-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, `${tag} project`)
  const group = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/label-groups`, { name: `${tag} Customer`, selection: 'SINGLE' })
  const acme = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/labels`, { name: 'Acme' })
  const beta = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/labels`, { name: 'Beta' })
  await call(request, 'POST', `/v1/labels/${acme.id}/commands/move`, { groupId: group.id })
  await call(request, 'POST', `/v1/labels/${beta.id}/commands/move`, { groupId: group.id })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work`)
  await page.getByRole('button', { name: /Create ticket/ }).first().click()
  const panel = page.getByRole('complementary', { name: 'Create ticket' })
  await panel.getByText('More properties').click()
  const picker = panel.getByRole('radiogroup', { name: `${tag} Customer` })
  await picker.getByRole('radio', { name: 'Acme' }).click()
  await picker.getByRole('radio', { name: 'Beta' }).click()
  await expect(picker.getByRole('radio', { name: 'Beta' })).toHaveAttribute('aria-checked', 'true')
  await expect(picker.getByRole('radio', { name: 'Acme' })).toHaveAttribute('aria-checked', 'false')
  await picker.getByRole('radio', { name: 'None' }).click()
  await expect(picker.getByRole('radio', { name: 'None' })).toHaveAttribute('aria-checked', 'true')
  await page.goto('about:blank')
})

/** A Project with two label groups (Customer takes one label, Area any number), five labels and four Tickets. */
async function labelGroupProject(request: APIRequestContext, tag: string) {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const project = await api.createProject(workspace, `${tag} project`)
  const customer = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/label-groups`, { name: 'Customer', selection: 'SINGLE' })
  const area = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/label-groups`, { name: 'Area', selection: 'MULTIPLE' })
  const label = async (name: string, group: string | null) => {
    const made = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/labels`, { name })
    if (group) await call(request, 'POST', `/v1/labels/${made.id}/commands/move`, { groupId: group })
    return made.id
  }
  const acme = await label('Acme', customer.id)
  const beta = await label('Beta', customer.id)
  const north = await label('North', area.id)
  const south = await label('South', area.id)
  const plain = await label('plain', null)
  const make = (name: string, labelIds: string[]) => call(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `${tag} ${name}`, labelIds })
  await make('t1', [acme, north])
  await make('t2', [beta, south])
  await make('t3', [plain])
  await make('t4', [])
  return { workspace, project: project.id, customer: customer.id, area: area.id }
}

test('PFI-169: the filter takes any label inside a group and every group together, and "No value" is a choice per group', async ({ page, request }) => {
  const tag = `e2e-lf-${randomUUID().slice(0, 6)}`
  const { workspace, project } = await labelGroupProject(request, tag)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project}/work?layout=table`)
  const rows = page.locator('.work-scroll tr[data-ticket-id]')
  await expect(rows).toHaveCount(4)
  const shows = async (...names: string[]) => {
    await expect(rows).toHaveCount(names.length)
    for (const name of names) await expect(rows.filter({ hasText: `${tag} ${name}` })).toHaveCount(1)
  }
  await page.getByRole('button', { name: 'Filter' }).click()
  const customer = page.locator('[data-label-group]').filter({ has: page.getByText('Customer', { exact: true }) })
  const area = page.locator('[data-label-group]').filter({ has: page.getByText('Area', { exact: true }) })
  await customer.getByRole('checkbox', { name: 'Acme' }).check()
  await shows('t1')
  await customer.getByRole('checkbox', { name: 'Beta' }).check()
  await shows('t1', 't2')
  await area.getByRole('checkbox', { name: 'South' }).check()
  await shows('t2')
  // The choice is in the address, so a reload shows the same Tickets.
  await expect(page).toHaveURL(/lset=/)
  await page.reload()
  await shows('t2')
  await page.getByRole('button', { name: 'Filter' }).click()
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await shows('t1', 't2', 't3', 't4')
  await page.locator('[data-label-group]').filter({ has: page.getByText('Customer', { exact: true }) }).getByRole('checkbox', { name: 'No value' }).check()
  await shows('t3', 't4')
  await page.waitForLoadState('networkidle')
  await page.goto('about:blank')
})

test('PFI-169: a Table groups by a label group, a Board by a choose-one group with a fixed grouping, and a deleted group falls back once', async ({ page, request }) => {
  const tag = `e2e-lv-${randomUUID().slice(0, 6)}`
  const { workspace, project, customer } = await labelGroupProject(request, tag)
  const saved = await call<{ id: string }>(request, 'POST', `/v1/projects/${project}/views`, { name: `${tag} by customer`, layout: 'TABLE', scope: 'PERSONAL', definition: { group: 'LABEL_GROUP', labelGroupId: customer, filter: { labelSets: [{ labelIds: [], includeNone: customer }] } } })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project}/work?layout=table`)
  await expect(page.locator('.work-scroll tr[data-ticket-id]')).toHaveCount(4)
  const groupSelect = page.getByRole('combobox', { name: 'Group' })
  await groupSelect.selectOption({ label: 'Label group: Area' })
  const headings = page.locator('.work-scroll tr.table-group')
  await expect(headings).toHaveCount(3)
  await expect(headings.nth(0)).toContainText('North')
  await expect(headings.nth(1)).toContainText('South')
  await expect(headings.nth(2)).toContainText('None')
  await expect(page.getByText(/appears in each group/)).toBeVisible()

  // A Board offers only the group that takes one label, and its columns cannot take a drop.
  await page.getByRole('button', { name: 'Board' }).click()
  // The Board's list of groups replaces the Table's: wait for that, do not read the list while it is changing.
  const groupOptions = page.getByRole('combobox', { name: 'Group' }).locator('option')
  await expect(groupOptions.filter({ hasText: 'Label group: Area' })).toHaveCount(0)
  await expect(groupOptions.filter({ hasText: 'Label group: Customer' })).toHaveCount(1)
  await page.getByRole('combobox', { name: 'Group' }).selectOption({ label: 'Label group: Customer' })
  for (const column of ['Acme', 'Beta', 'None']) await expect(page.getByRole('region', { name: column, exact: true })).toBeVisible()
  await expect(page.getByText('Cards cannot be dragged in this grouping')).toBeVisible()

  // The saved View groups by Customer; once the group is deleted it opens with the default grouping, says so once, and
  // keeps the label condition as a plain one.
  await page.goto(`/w/${workspace}/projects/${project}/work?v=${saved.id}`)
  await expect(page.getByRole('combobox', { name: 'Group' })).toHaveValue(`LABEL_GROUP:${customer}`)
  await expect(page.getByText(/grouped by was deleted/)).toBeHidden()
  await call(request, 'DELETE', `/v1/label-groups/${customer}?expectedVersion=1`)
  await page.reload()
  await expect(page.getByText(/grouped by was deleted/)).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Group' })).not.toHaveValue(`LABEL_GROUP:${customer}`)
  await page.getByRole('button', { name: 'Got it' }).click()
  await expect(page.getByText(/grouped by was deleted/)).toBeHidden()
  await page.reload()
  await expect(page.getByRole('combobox', { name: 'Group' })).not.toHaveValue(`LABEL_GROUP:${customer}`)
  await expect(page.getByText(/grouped by was deleted/)).toBeHidden()
  await page.waitForLoadState('networkidle')
  await page.goto('about:blank')
})

test('An archived Project: no adding of existing children, templates and label groups are read-only, and the workflow editor is read-only', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-arch-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, `${tag} project`)
  const epic = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `${tag} epic`, hierarchyKind: 'EPIC' })
  await api.createTicket(project.id, `${tag} loose task`)
  await call(request, 'POST', `/v1/projects/${project.id}/ticket-templates`, { name: `${tag} Bug`, title: '[Bug] ' })
  await call(request, 'POST', `/v1/projects/${project.id}/label-groups`, { name: `${tag} Customer`, selection: 'SINGLE' })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${epic.id}`)
  await expect(page.getByRole('button', { name: 'Add existing task' })).toBeVisible()
  await call(request, 'POST', `/v1/projects/${project.id}/commands/archive`, {})

  // The panel of the Epic no longer offers either way of adding a child.
  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${epic.id}`)
  await expect(page.getByRole('complementary', { name: 'Ticket detail' }).getByText(`${tag} epic`).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add existing task' })).toHaveCount(0)

  // The settings still show the templates and the label groups, with the cards frozen.
  await page.goto(`/w/${workspace}/projects/${project.id}/settings`)
  // (Text is read from the cards, not looked for as visible: WebKit does not keep a grid card whole across the columns of this page.)
  await expect(page.locator('.life-frozen')).toHaveAttribute('inert', '')
  await expect(page.locator('.life-frozen .templates-card')).toContainText(`${tag} Bug`)
  await expect(page.locator('.life-frozen .labels-card')).toContainText(`${tag} Customer`)

  // The editor opens, reads, and says why it cannot change anything.
  await page.goto(`/w/${workspace}/projects/${project.id}/workflow`)
  await expect(page.getByText(/This Project is archived, so its workflow can be read here but not changed/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'View workflow' })).toBeVisible()
  await page.getByRole('button', { name: /^Select state/ }).first().click()
  await expect(page.getByRole('textbox', { name: /^Name of / }).first()).toBeDisabled()
  await page.waitForLoadState('networkidle')
  await page.goto('about:blank')
})
