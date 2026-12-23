import axe from 'axe-core'
import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// axe-core from node_modules (a devDependency of apps/e2e): injected into every page, no network.
const AXE = axe.source

/**
 * What the accessibility pass fixed stays fixed: axe on the screens it found them on, with the rules that pass now. More rules
 * join this list as their findings are fixed (the Docs tree's aria-required-children, the Markdown task boxes' label).
 */

test('axe finds nothing of the rules already fixed on the Board, the List and the ticket panel', async ({ page, request }) => {
  test.setTimeout(120_000)
  const api = await apiAs(request, accountA.email)
  const ws = await api.workspaceId()
  const project = await api.createProject(ws, `e2e-axe ${randomUUID().slice(0, 6)}`)
  const epic = await api.createTicket(project.id, 'An epic')
  const patch = (id: string, revisionNo: number, data: object) => request.fetch(`/v1/tickets/${id}`, { method: 'PATCH', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { expectedRevision: revisionNo, ...data } })
  const long = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1} with [a link](https://example.com)`).join('\n\n')
  await patch(epic.id, epic.revisionNo, { descriptionMd: long })
  const board = await api.board(project.id)
  const doing = board.columns.find((c) => /progress/i.test(c.name))
  const child = await api.createTicket(project.id, 'A child')
  if (doing) await api.moveTicket(child.id, doing.stateId, child.revisionNo)
  await logIn(page, accountA.email)
  await page.context().addInitScript({ content: AXE })
  const base = `/w/${ws}/projects/${project.id}/work`
  const rules = ['aria-progressbar-name', 'nested-interactive', 'definition-list', 'heading-order', 'scrollable-region-focusable', 'color-contrast', 'landmark-one-main', 'landmark-banner-is-top-level', 'landmark-no-duplicate-main', 'region']
  const out: string[] = []
  for (const [name, url] of [['board', `${base}?layout=board`], ['list', `${base}?layout=list`], ['epic panel', `${base}?layout=board&panel=ticket:${epic.id}`], ['child panel', `${base}?layout=board&panel=ticket:${child.id}`]] as const) {
    await page.goto(url)
    await expect(page.getByRole('heading').first()).toBeVisible()
    await page.waitForTimeout(1200)
    const found = await page.evaluate(async (ids) => {
      const r = await (window as unknown as { axe: { run: (c: Document, o: object) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[]; html: string }> }> }> } }).axe.run(document, { runOnly: ids })
      return r.violations.map((v) => `${v.id}(${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ').slice(0, 50)).join(' | ')}`)
    }, rules)
    for (const f of found) out.push(`${name}: ${f}`)
  }
  expect(out, 'axe violations of the rules that pass').toEqual([])
})

test('axe finds nothing on a channel with the unread mark and on a ticket panel with its hints', async ({ page, request }) => {
  test.setTimeout(120_000)
  const api = await apiAs(request, accountA.email)
  const ws = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const person = await api.newPerson(ws, 'axe')
  await logIn(page, person.email)
  const me = (await (await page.request.get('/v1/me', { headers: { 'x-penfii-client': '1' } })).json()) as { id: string }
  const channel = await api.createChannel(ws, `e2e-axe-${tag}`)
  await api.addChannelMember(channel.id, me.id)
  const said = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd: `unread ${tag}`, threadRootId: null, replyToId: null } })
  expect(said.ok()).toBe(true)
  const project = await api.createProject(ws, `e2e-axe-hint ${tag}`)
  const ticket = await api.createTicket(project.id, 'Hints')
  // The mark stays as long as reading is not recorded.
  let release!: () => void
  const gate = new Promise<void>((done) => { release = done })
  await page.route(`**/v1/conversations/${channel.conversationId}/read`, async (route) => {
    if (route.request().method() === 'POST') await gate
    await route.continue()
  })
  await page.context().addInitScript({ content: AXE })
  const rules = ['color-contrast', 'region', 'landmark-unique', 'aria-valid-attr-value', 'label', 'target-size']
  const run = (): Promise<string[]> => page.evaluate(async (ids) => (await (window as unknown as { axe: { run: (c: Document, o: object) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[] }> }> }> } }).axe.run(document, { runOnly: ids })).violations.map((v) => `${v.id}(${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ').slice(0, 50)).join(' | ')}`), rules)
  await page.goto(`/w/${ws}/c/${channel.conversationId}`)
  await expect(page.locator('.unread-flag')).toBeVisible()
  expect(await run(), 'channel with the unread mark').toEqual([])
  // Reading is recorded while this person is still signed in.
  const recorded = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/v1/conversations/${channel.conversationId}/read`))
  release()
  await recorded
  // The page is left first: an open one goes on asking, and would be answered 401.
  await page.goto('about:blank')
  await page.context().clearCookies()
  await logIn(page, accountA.email)
  await page.goto(`/w/${ws}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await expect(page.getByText('The date it should be finished.', { exact: false })).toBeVisible()
  await page.locator('.props-more-toggle').click()
  await expect(page.getByText('The requester is information only and gives no access.')).toBeVisible()
  expect(await run(), 'ticket panel with both hints').toEqual([])
})

test('axe finds nothing in rendered Markdown (task boxes, scrolling code) or in the Editor with its menu open', async ({ page, request }) => {
  test.setTimeout(120_000)
  const api = await apiAs(request, accountA.email)
  const ws = await api.workspaceId()
  const doc = await api.createDoc(ws, `e2e axe md ${randomUUID().slice(0, 6)}`)
  const saved = await request.fetch(`/v1/docs/${doc.id}/content`, { method: 'PUT', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { expectedRevisionNo: doc.revisionNo, title: 'e2e axe md', contentMd: `# Axe\n\n- [x] shipped\n- [ ] waiting\n\n\`\`\`ts\nconst veryLongLine = '${'x'.repeat(400)}'\n\`\`\`\n` } })
  expect(saved.ok()).toBe(true)
  await logIn(page, accountA.email)
  await page.context().addInitScript({ content: AXE })
  const rules = ['label', 'scrollable-region-focusable', 'aria-allowed-attr', 'aria-required-attr', 'nested-interactive']
  const run = (): Promise<string[]> => page.evaluate(async (ids) => {
    // The @ menu's list is left out of the scrolling rule: it is a listbox moved through with aria-activedescendant from the textarea, which keeps the focus (the keyboard needs no stop on the list itself).
    const r = await (window as unknown as { axe: { run: (c: object, o: object) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[] }> }> }> } }).axe.run({ include: [['body']], exclude: [['.md-menu']] }, { runOnly: { type: 'rule', values: ids } })
    return r.violations.map((v) => `${v.id}(${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ').slice(0, 50)).join(' | ')}`)
  }, rules)
  await page.goto(`/w/${ws}/docs?doc=${doc.id}`)
  await expect(page.getByRole('checkbox', { name: 'Done' }).first()).toBeVisible()
  await expect(page.getByRole('region', { name: 'Code' }).first()).toBeVisible()
  expect(await run(), 'reading view').toEqual([])
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const box = page.locator('[data-doc-editor] textarea.md-textarea')
  await box.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('\n@')
  await expect(page.locator('.md-menu [role=option]').first()).toBeVisible()
  expect(await run(), 'editor with the @ menu open').toEqual([])
})

// A11-16: the Docs tree is a navigation of nested lists with links and expand buttons, not a role=tree that held buttons.
test('axe finds nothing on the Docs tree, in the workspace and in a project, with pages nested three deep', async ({ page, request }) => {
  test.setTimeout(120_000)
  const api = await apiAs(request, accountA.email)
  const ws = await api.workspaceId()
  const project = await api.createProject(ws, `e2e-axe-tree ${randomUUID().slice(0, 6)}`)
  const docAt = async (title: string, parentId?: string, projectId?: string) => {
    const response = await request.fetch(`/v1/workspaces/${ws}/docs`, { method: 'POST', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { title, visibility: projectId ? 'PROJECT' : 'WORKSPACE', parentId: parentId ?? null, projectId: projectId ?? null, ...(projectId ? { scopeProjectId: projectId } : {}) } })
    expect(response.ok(), await response.text()).toBe(true)
    return (await response.json()) as { id: string }
  }
  const top = await docAt(`axe top ${randomUUID().slice(0, 4)}`)
  const middle = await docAt('axe middle', top.id)
  await docAt('axe leaf', middle.id)
  await docAt('axe project page', undefined, project.id)
  await logIn(page, accountA.email)
  await page.context().addInitScript({ content: AXE })
  const rules = ['aria-required-children', 'aria-valid-attr-value', 'list', 'listitem', 'landmark-unique', 'landmark-one-main', 'region', 'button-name', 'link-name']
  const out: string[] = []
  for (const [name, url] of [['workspace tree', `/w/${ws}/docs?doc=${top.id}`], ['project tree', `/w/${ws}/projects/${project.id}/docs`]] as const) {
    await page.goto(url)
    const tree = page.getByRole('navigation', { name: 'Document list' })
    await expect(tree.getByRole('link').first()).toBeVisible()
    // Every level open: the nested lists and the expand buttons are what is measured. A clicked Expand button becomes a Collapse
    // button and may show Expand buttons of its own, so the set is read again after each click (a list taken once points past its
    // end as soon as the Workspace holds more than a few nested pages, and the click waits for an element that is not there).
    const closed = tree.getByRole('button', { name: /^Expand/ })
    for (let step = 0; step < 200 && (await closed.count()) > 0; step += 1) await closed.first().click({ timeout: 5000 })
    await expect(closed).toHaveCount(0)
    const found = await page.evaluate(async (ids) => (await (window as unknown as { axe: { run: (c: Document, o: object) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[] }> }> }> } }).axe.run(document, { runOnly: ids })).violations.map((v) => `${v.id}(${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ').slice(0, 50)).join(' | ')}`), rules)
    for (const f of found) out.push(`${name}: ${f}`)
  }
  expect(out, 'axe violations on the Docs tree').toEqual([])
})

// The re-measure on QA found one rule left: the pages before sign-in had no main landmark.
test('axe finds no landmark violation on the pages before sign-in', async ({ page, allowProblem }) => {
  // Signed out: the session check answers 401, and a made-up invitation is not found.
  allowProblem(/^401 GET .*\/v1\/me/)
  allowProblem(/^404 POST .*\/v1\/invitations\/preview/)
  allowProblem(/status of 40[14]/)
  await page.context().addInitScript({ content: AXE })
  const rules = ['region', 'landmark-one-main', 'landmark-no-duplicate-main', 'landmark-main-is-top-level', 'label', 'button-name', 'link-name']
  const out: string[] = []
  for (const url of ['/login', '/forgot-password', '/reset-password#none', '/invite/none']) {
    await page.goto(url)
    await expect(page.getByRole('heading').first()).toBeVisible()
    const found = await page.evaluate(async (ids) => (await (window as unknown as { axe: { run: (c: Document, o: object) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[] }> }> }> } }).axe.run(document, { runOnly: ids })).violations.map((v) => `${v.id}(${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ').slice(0, 50)).join(' | ')}`), rules)
    for (const f of found) out.push(`${url}: ${f}`)
  }
  expect(out, 'axe violations before sign-in').toEqual([])
})

