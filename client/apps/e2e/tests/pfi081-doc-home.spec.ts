import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { Api, apiAs, signedInContext } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

type Doc = { id: string; title: string; projectId: string | null; parentId: string | null; visibility: string; revisionNo: number }
type Pin = { id: string; kind: string; doc?: { id: string } }
type Pins = { pins: Pin[] }
type Recent = { items: Array<{ docId: string; kinds: Array<{ kind: string }> }> }

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

async function searchDocIds(request: APIRequestContext, workspace: string, q: string) {
  const params = new URLSearchParams({ q, kind: 'doc' })
  const response = await call<{ results: Array<{ id: string }> }>(request, 'GET', `/v1/workspaces/${workspace}/search?${params}`)
  return response.results.map((result) => result.id).sort()
}

const test = watchedTest.extend<{
  docs: {
    request: APIRequestContext
    workspace: string
    home: string
    tag: string
    project: (suffix: string) => Promise<{ id: string; name: string }>
    create: (suffix: string, fields?: Record<string, unknown>) => Promise<Doc>
    remove: (id: string) => Promise<void>
    track: (path: string, method?: 'DELETE' | 'POST') => void
  }
}>({
  docs: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-knowledge-${randomUUID().slice(0, 8)}`
    const cleanup = new Map<string, 'DELETE' | 'POST'>()
    const project = async (suffix: string) => {
      const name = `${tag} ${suffix}`
      return { ...await api.createProject(workspace, name), name }
    }
    const create = async (suffix: string, fields: Record<string, unknown> = {}) => {
      const doc = await call<Doc>(request, 'POST', `/v1/workspaces/${workspace}/docs`, {
        title: `${tag} ${suffix}`, visibility: 'WORKSPACE', ...fields,
      })
      cleanup.set(`/v1/docs/${doc.id}`, 'DELETE')
      return doc
    }
    const remove = async (id: string) => {
      const path = `/v1/docs/${id}`
      await call(request, 'DELETE', path)
      cleanup.delete(path)
    }
    try {
      await provide({ request, workspace, home: `/w/${workspace}/docs`, tag, project, create, remove, track: (path, method = 'DELETE') => { cleanup.set(path, method) } })
    } finally {
      // The API has no Project deletion. Only uniquely named test Projects may remain.
      if (page.url() !== 'about:blank') await page.goto('about:blank')
      const failures: string[] = []
      for (const [path, method] of [...cleanup].reverse()) {
        const response = await request.fetch(path, { method, headers })
        if (!response.ok()) failures.push(`${method} ${path}: ${await response.text()}`)
      }
      const logout = await request.post('/v1/session/logout', { headers })
      expect(logout.ok()).toBe(true)
      expect(failures, 'test data cleanup').toEqual([])
    }
  },
})

test('doc homes show scoped cards, remember return state and start a scoped search', async ({ page, docs }) => {
  const { workspace, request, tag } = docs
  const project = await docs.project('source')
  const empty = await docs.project('empty')
  const doc = await docs.create('in project', { projectId: project.id, contentMd: 'A document shown in the page viewer.' })
  const outside = await docs.create('outside project')
  const root = `/w/${workspace}/projects/${project.id}/docs`
  await call(request, 'PUT', `/v1/workspaces/${workspace}/favorites`, { kind: 'DOC', targetId: doc.id })
  docs.track(`/v1/workspaces/${workspace}/favorites/DOC/${doc.id}`)
  const { pins: [pin] } = await call<Pins>(request, 'POST', `/v1/projects/${project.id}/pins`, { docId: doc.id })
  docs.track(`/v1/pins/${pin.id}`)

  await page.setViewportSize({ width: 1280, height: 420 })
  await page.goto(`${root}?doc=${doc.id}`)
  await expect(page.getByRole('heading', { name: doc.title })).toBeVisible()
  await expect(page.locator('.doc-content .md-body')).toBeVisible()
  await expect.poll(async () => {
    const history = await call<Recent>(request, 'GET', `/v1/workspaces/${workspace}/docs/recent?kind=VIEWED`)
    return history.items.map((item) => item.docId)
  }).toContain(doc.id)

  await page.goto(docs.home)
  const projects = page.getByRole('region', { name: 'Projects', exact: true })
  const projectRow = projects.getByRole('listitem').filter({ hasText: project.name })
  await expect(projectRow).toContainText('1 document(s)')
  await expect(projects.getByRole('listitem').filter({ hasText: empty.name })).toContainText('0 document(s)')
  await projects.getByRole('link', { name: project.name }).click()
  await expect(page).toHaveURL(root)
  await expect(page.getByRole('region', { name: 'Projects', exact: true })).toHaveCount(0)

  const recent = page.getByRole('region', { name: 'Continue working' })
  const favorites = page.locator('.doc-home').getByRole('region', { name: 'Favorites', exact: true })
  const keys = page.getByRole('region', { name: 'Key docs' })
  const activity = page.getByRole('region', { name: 'Doc activity in your organization' })
  for (const card of [recent, favorites, keys, activity]) {
    await expect(card.getByRole('link', { name: doc.title, exact: true })).toBeVisible()
    await expect(card.getByRole('link', { name: outside.title, exact: true })).toHaveCount(0)
  }
  await expect(recent).toContainText('Opened')

  const search = page.getByRole('search').getByRole('textbox', { name: 'Search documents' })
  await search.fill(tag)
  const scroller = page.locator('.project-page')
  const docLink = activity.getByRole('link', { name: doc.title, exact: true })
  await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight })
  const scrollKey = `penfii.docHome.scroll:${workspace}:${project.id}`
  await expect.poll(() => page.evaluate((key) => Number(sessionStorage.getItem(key)), scrollKey)).toBeGreaterThan(0)
  const scroll = await scroller.evaluate((element) => element.scrollTop)
  await docLink.click()
  await expect(page.getByRole('heading', { name: doc.title })).toBeVisible()
  await page.goBack()
  await expect(search).toHaveValue(tag)
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeCloseTo(scroll, 0)

  await activity.getByRole('button', { name: 'More' }).click()
  const created = page.getByRole('button', { name: 'Created', exact: true })
  await created.click()
  await expect(created).toHaveAttribute('aria-pressed', 'true')
  await page.locator('.doc-page').getByRole('link', { name: doc.title, exact: true }).click()
  await expect(page.getByRole('heading', { name: doc.title })).toBeVisible()
  await page.goBack()
  await expect(created).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Back to doc home' }).click()

  await expect.poll(() => searchDocIds(request, workspace, tag), { timeout: 30_000 }).toEqual([doc.id, outside.id].sort())
  await expect(search).toHaveValue(tag)
  await search.press('Enter')
  await expect(page).toHaveURL(/tab=doc/)
  const box = page.getByRole('textbox', { name: /^Words and filters/ })
  await expect(box).toHaveValue(`${tag} project:${project.id}`)
  await expect(page.locator('.search-results').getByRole('link', { name: new RegExp(doc.title) })).toBeVisible()
  await expect(page.locator('.search-results').getByRole('link', { name: new RegExp(outside.title) })).toHaveCount(0)
  await page.goBack()
  await expect(search).toHaveValue(tag)
})

test('many documents remain usable in the home in English and Korean, including keyboard navigation', async ({ page, docs }) => {
  const project = await docs.project('large home')
  const items: Doc[] = []
  for (let index = 0; index < 48; index += 1) {
    items.push(await docs.create(`large ${String(index + 1).padStart(2, '0')}`, { projectId: project.id }))
  }
  const root = `/w/${docs.workspace}/projects/${project.id}/docs`
  await page.addInitScript(() => { try { localStorage.setItem('penfii.locale', 'en-US') } catch { /* initial about:blank has no storage */ } })
  await page.goto(root)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
  const tree = page.getByRole('navigation', { name: 'Document list' })
  await expect(tree.getByRole('link')).toHaveCount(48)
  const first = tree.getByRole('link', { name: items[0].title })
  await first.focus()
  await expect(first).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: items[0].title })).toBeVisible()
  await page.goto(docs.home)
  await expect(page.getByRole('region', { name: 'Projects', exact: true }).getByRole('listitem').filter({ hasText: project.name })).toContainText('48 document(s)')

  await page.addInitScript(() => { try { localStorage.setItem('penfii.locale', 'ko-KR') } catch { /* initial about:blank has no storage */ } })
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko-KR')
  await expect(page.getByRole('navigation', { name: '문서 목록' }).getByRole('link', { name: items[0].title })).toBeVisible()
  await expect(page.getByRole('navigation', { name: '문서 목록' }).getByRole('link', { name: items[47].title })).toBeVisible()
})

test('project draft continues under its parent, survives a reload and recovers after parent deletion', async ({ page, docs }) => {
  const project = await docs.project('drafts')
  const parent = await docs.create('draft parent', { projectId: project.id })
  const root = `/w/${docs.workspace}/projects/${project.id}/docs`
  const draftTitle = page.getByRole('textbox', { name: 'Title (required)' })
  const draftCard = page.getByRole('region', { name: 'Draft in progress' })
  const prompt = page.getByRole('dialog', { name: 'You have a document in progress' })
  const title = `${docs.tag} draft`

  await page.goto(root)
  await page.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: parent.title }).hover()
  await page.getByRole('button', { name: `Add subpage: ${parent.title}` }).click()
  await expect(page).toHaveURL(new RegExp(`parent=${parent.id}`))
  await draftTitle.fill(title)
  await page.locator('[data-doc-editor] textarea.md-textarea').fill('A body saved only in this browser.')
  await expect(page.getByText(/This browser keeps the draft/)).toBeVisible()
  await page.reload()
  await expect(draftTitle).toHaveValue(title)
  await expect(page.locator('[data-doc-editor] textarea.md-textarea')).toHaveValue('A body saved only in this browser.')
  await page.goBack()
  await expect(draftCard).toContainText(title)

  await page.getByRole('main').getByRole('button', { name: 'New document', exact: true }).click()
  await prompt.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(draftTitle).toHaveValue(title)
  await expect(page).toHaveURL(new RegExp(`parent=${parent.id}`))
  await page.goBack()
  await expect(draftCard).toContainText(title)

  await docs.remove(parent.id)
  await draftCard.getByRole('button', { name: 'Continue' }).click()
  const recovery = page.getByRole('dialog', { name: 'The place this draft was started is not available' })
  await expect(recovery).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: parent.title })).toHaveCount(0)
  await recovery.getByRole('button', { name: 'Continue here' }).click()
  await expect(draftTitle).toHaveValue(title)
  // The draft's own address, not only "no parent": the late close event of the dialog used to go back to the Doc home (PFI-258).
  await expect(page).toHaveURL(/\/docs\?draft=1$/)
  await page.goBack()
  await expect(draftCard).toContainText(title)

  await page.getByRole('main').getByRole('button', { name: 'New document', exact: true }).click()
  await prompt.getByRole('button', { name: 'Discard and start new' }).click()
  await expect(draftTitle).toHaveValue('')
  await expect(page.locator('[data-doc-editor] textarea.md-textarea')).toHaveValue('')
  await page.getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(draftCard).toHaveCount(0)
  await expect(page.locator('.doc-home').getByText('Create the first page')).toBeVisible()
})

test('a template previews its content and creates an editable document in the current project', async ({ page, docs }) => {
  const { workspace, request, tag } = docs
  const text = 'Decisions and follow-up actions.'
  const source = await docs.create('template source', {
    contentMd: text,
  })
  const root = `/v1/workspaces/${workspace}`
  const name = `${tag} agenda`
  const template = await call<{ id: string }>(request, 'POST', `${root}/doc-templates`, { name, fromDocId: source.id })
  docs.track(`${root}/doc-templates/${template.id}`)
  const project = await docs.project('template project')

  await page.goto(`/w/${workspace}/projects/${project.id}/docs`)
  await page.getByRole('button', { name: `Start from “${name}”` }).click()
  const dialog = page.getByRole('dialog', { name: 'New document' })
  await expect(dialog.getByRole('region', { name: 'Template preview' })).toContainText(text)
  const title = dialog.getByRole('textbox', { name: 'Title' })
  await expect(title).toHaveValue(new RegExp(`^${name}.*\\d{4}-\\d{2}-\\d{2}$`))
  const editedTitle = `${tag} meeting`
  await title.fill(editedTitle)
  const creating = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `${root}/docs`)
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()
  const response = await creating
  expect(response.ok()).toBe(true)
  const created = await response.json() as Doc
  docs.track(`/v1/docs/${created.id}`)
  await expect(page.getByRole('textbox', { name: 'Document title' })).toHaveValue(editedTitle)
  await expect(page.locator('[data-doc-editor] textarea.md-textarea')).toHaveValue(text)
  expect(created.projectId).toBe(project.id)
})

test('key docs can be picked by title and reordered without changing ticket or URL pins', async ({ page, docs }) => {
  const { workspace, request } = docs
  const project = await docs.project('pins')
  const first = await docs.create('first pin', { projectId: project.id })
  const second = await docs.create('second pin', { projectId: project.id })
  const outside = await docs.create('not pinnable here')
  const ticket = await new Api(request).createTicket(project.id, `${docs.tag} pinned ticket`)
  docs.track(`/v1/tickets/${ticket.id}/commands/trash`, 'POST')
  const url = 'https://example.test/knowledge'
  const pinPath = `/v1/projects/${project.id}/pins`
  const { pins: [ticketPin] } = await call<Pins>(request, 'POST', pinPath, { ticketId: ticket.id })
  docs.track(`/v1/pins/${ticketPin.id}`)
  const { pins: [, linkPin] } = await call<Pins>(request, 'POST', pinPath, { url, title: 'Knowledge link' })
  docs.track(`/v1/pins/${linkPin.id}`)

  await page.goto(`/w/${workspace}/projects/${project.id}`)
  const pins = page.getByRole('region', { name: 'Pins', exact: true })
  // The pin forms are folded behind their buttons (L9).
  await pins.getByRole('button', { name: 'Add a key doc' }).click()
  const picker = pins.getByRole('combobox', { name: 'Choose a document' })
  await picker.fill(outside.title)
  await expect(pins.getByRole('option', { name: 'No matching document' })).toBeVisible()
  await picker.press('Escape')
  await expect(picker).toHaveAttribute('aria-expanded', 'false')
  for (const doc of [first, second]) {
    await picker.fill(doc.title)
    await expect(pins.getByRole('option', { name: doc.title })).toBeVisible()
    await picker.press('Enter')
    const pinning = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === pinPath)
    await pins.getByRole('button', { name: 'Pin a key doc' }).click()
    const response = await pinning
    expect(response.ok()).toBe(true)
    const { pins: updated } = await response.json() as Pins
    const pin = updated.find((item) => item.doc?.id === doc.id)
    expect(pin).toBeDefined()
    docs.track(`/v1/pins/${pin!.id}`)
    await expect(pins.getByRole('link', { name: doc.title })).toBeVisible()
  }
  await pins.getByRole('button', { name: `Move ${second.title} up` }).click()
  await expect(pins.getByRole('link').filter({ hasText: / (first|second) pin$/ })).toHaveText([second.title, first.title])
  const stored = await call<Pins>(request, 'GET', pinPath)
  expect(stored.pins.map((pin) => pin.kind)).toEqual(['TICKET', 'URL', 'DOC', 'DOC'])
  expect(stored.pins.slice(2).map((pin) => pin.doc?.id)).toEqual([second.id, first.id])
  await expect(pins.getByRole('link', { name: 'Knowledge link' })).toHaveAttribute('href', url)
  await expect(pins.locator(`a[href$="panel=ticket:${ticket.id}"]`)).toBeVisible()

  await page.goto(`/w/${workspace}/projects/${project.id}/docs`)
  await expect(page.getByRole('region', { name: 'Key docs' }).getByRole('link')).toHaveText([second.title, first.title])
})

test('moving a subtree previews the project change and links the open document to its new location', async ({ page, docs }) => {
  const { workspace, request } = docs
  const source = await docs.project('move source')
  const target = await docs.project('move target')
  const parent = await docs.create('move parent', { projectId: source.id })
  const child = await docs.create('inherited child', { parentId: parent.id })
  expect(child.projectId).toBe(source.id)
  const root = `/w/${workspace}/projects/${source.id}/docs`
  const ids = [parent.id, child.id].sort()
  const inProject = (id: string) => searchDocIds(request, workspace, `${docs.tag} project:${id}`)
  await expect.poll(() => inProject(source.id), { timeout: 30_000 }).toEqual(ids)

  await page.goto(`${root}?doc=${parent.id}`)
  await page.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: parent.title }).hover()
  const move = page.getByRole('button', { name: `Move: ${parent.title}` })
  await move.click()
  const dialog = page.getByRole('dialog', { name: 'Move document' })
  const destinationProject = dialog.getByRole('combobox', { name: 'Project', exact: true })
  await expect(destinationProject).toBeEnabled()
  await destinationProject.selectOption(target.id)
  await expect(dialog.getByRole('status')).toContainText('This document and 1 subpage(s) move together.')
  await expect(dialog.getByRole('status')).toContainText(`from “${source.name}” to “${target.name}”`)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL(`${root}?doc=${parent.id}`)
  expect((await call<Doc>(request, 'GET', `/v1/docs/${parent.id}`)).projectId).toBe(source.id)

  await page.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: parent.title }).hover()
  await move.click()
  await destinationProject.selectOption(target.id)
  await expect(dialog.getByRole('status')).toContainText(`to “${target.name}”`)
  await dialog.getByRole('button', { name: 'Move', exact: true }).click()
  const link = page.getByRole('link', { name: 'Open in its new location' })
  const destination = `/w/${workspace}/projects/${target.id}/docs?doc=${parent.id}`
  await expect(link).toHaveAttribute('href', destination)
  await link.click()
  await expect(page).toHaveURL(destination)
  await expect(page.getByRole('heading', { name: parent.title })).toBeVisible()
  await expect(link).toHaveCount(0)
  expect(await call<Doc>(request, 'GET', `/v1/docs/${child.id}`)).toMatchObject({
    parentId: parent.id, projectId: target.id, visibility: child.visibility,
  })
  await page.goto(docs.home)
  const projects = page.getByRole('region', { name: 'Projects', exact: true })
  await expect(projects.getByRole('listitem').filter({ hasText: source.name })).toContainText('0 document(s)')
  await expect(projects.getByRole('listitem').filter({ hasText: target.name })).toContainText('2 document(s)')
  await expect.poll(() => inProject(target.id), { timeout: 30_000 }).toEqual(ids)
  expect(await inProject(source.id)).toEqual([])
})

test('the info fold persists across reload and opens as a sheet on a narrow screen', async ({ page, docs }) => {
  const doc = await docs.create('info panel')
  await page.goto(`${docs.home}?doc=${doc.id}`)
  const hide = page.getByRole('button', { name: 'Hide info panel' })
  const show = page.getByRole('button', { name: 'Show info panel' })
  await expect(hide).toHaveAttribute('aria-expanded', 'true')
  await hide.press('Enter')
  await expect(show).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('#doc-aside')).toBeHidden()
  await page.reload()
  await expect(show).toHaveAttribute('aria-expanded', 'false')
  await show.press('Enter')
  await expect(hide).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('#doc-aside')).toBeVisible()

  await page.setViewportSize({ width: 390, height: 760 })
  await show.click()
  await expect(show).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('dialog', { name: 'About this page' }).locator('#doc-aside')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(show).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('article').getByRole('heading', { name: doc.title })).toBeVisible()
  expect((await call<Doc>(docs.request, 'GET', `/v1/docs/${doc.id}`)).revisionNo).toBe(doc.revisionNo)
})

test('a second account sees only shared docs and its own opened history', async ({ docs, browser, watchPage }) => {
  const { context, page: viewer } = await signedInContext(browser, accountB.email, watchPage)
  const { workspace, request } = docs
  const activity = viewer.getByRole('region', { name: 'Doc activity in your organization' })
  try {
    const owner = await new Api(request).me()
    const reader = await new Api(viewer.request).me()
    const project = await docs.project('permission scope')
    const grant = `/v1/projects/${project.id}/grants/${reader.id}`
    await call(request, 'PUT', grant, { role: 'VIEWER' })
    docs.track(grant)
    const shared = await docs.create('shared read-only', {
      projectId: project.id, visibility: 'RESTRICTED', participants: [{ userId: reader.id, role: 'VIEWER' }], contentMd: 'A shared page shown in the read-only viewer.',
    })
    const secret = await docs.create('unshared parent', { projectId: project.id, visibility: 'RESTRICTED' })
    const visibleChild = await docs.create('readable child', { parentId: secret.id, visibility: 'WORKSPACE' })
    const projectRoot = `/w/${workspace}/projects/${project.id}`
    const pinsPath = `/v1/projects/${project.id}/pins`
    for (const doc of [shared, secret, visibleChild]) {
      const { pins } = await call<Pins>(request, 'POST', pinsPath, { docId: doc.id })
      docs.track(`/v1/pins/${pins.find((pin) => pin.doc?.id === doc.id)!.id}`)
    }

    await viewer.goto(docs.home)
    await expect(activity.getByRole('link', { name: visibleChild.title })).toBeVisible()
    await expect(activity.getByRole('link', { name: shared.title })).toBeVisible()
    await expect(viewer.getByText(secret.title, { exact: true })).toHaveCount(0)
    const projectCard = viewer.getByRole('region', { name: 'Projects', exact: true })
    await expect(projectCard.getByRole('listitem').filter({ hasText: project.name })).toContainText('2 document(s)')
    const keyDocs = viewer.getByRole('region', { name: 'Key docs', exact: true })
    await expect(keyDocs.getByRole('link', { name: visibleChild.title })).toBeVisible()
    await expect(keyDocs.getByRole('link', { name: secret.title })).toHaveCount(0)
    // A page whose parent the viewer cannot see is a top-level one (depth 0: the row's indent is the smallest).
    await expect(viewer.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: visibleChild.title }).locator('xpath=ancestor::div[contains(@class, "doc-tree-row")]')).toHaveCSS('padding-left', '4px')
    const denied = await viewer.request.get(`/v1/docs/${secret.id}`)
    expect(denied.status()).toBe(404)
    await activity.getByRole('link', { name: shared.title }).click()
    await expect(viewer.getByText('You can only read this document.')).toBeVisible()
    await expect(viewer.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
    await expect(viewer.locator('.doc-content .md-body')).toBeVisible()

    const recentPath = `/v1/workspaces/${workspace}/docs/recent?kind=VIEWED`
    const viewed = async (session: APIRequestContext) => (await call<Recent>(session, 'GET', recentPath)).items.map((item) => item.docId)
    await expect.poll(() => viewed(viewer.request)).toContain(shared.id)
    expect(await viewed(request)).not.toContain(shared.id)
    await viewer.goBack()
    const recent = viewer.getByRole('region', { name: 'Continue working' })
    await expect(recent.getByRole('link', { name: shared.title })).toBeVisible()

    await call(request, 'PUT', `/v1/docs/${shared.id}/participants`, { participants: [{ userId: owner.id, role: 'MANAGER' }] })
    await viewer.reload()
    await expect(activity.getByRole('link', { name: visibleChild.title })).toBeVisible()
    await expect(activity.getByRole('link', { name: shared.title })).toHaveCount(0)
    await expect(recent.getByRole('link', { name: shared.title })).toHaveCount(0)
    await expect(keyDocs.getByRole('link', { name: shared.title })).toHaveCount(0)
    await expect(projectCard.getByRole('listitem').filter({ hasText: project.name })).toContainText('1 document(s)')
    expect(await viewed(viewer.request)).not.toContain(shared.id)

    await projectCard.getByRole('link', { name: project.name }).click()
    const tabs = viewer.getByRole('navigation', { name: project.name, exact: true })
    await tabs.locator(`a[href="${projectRoot}"]`).click()
    const pins = viewer.getByRole('region', { name: 'Pins', exact: true })
    await expect(pins.getByRole('link', { name: visibleChild.title })).toBeVisible()
    await expect(pins.getByRole('combobox', { name: 'Choose a document' })).toHaveCount(0)
    await expect(pins.getByRole('button', { name: 'Add a key doc' })).toHaveCount(0)
    const forbidden = await viewer.request.post(pinsPath, { headers, data: { docId: visibleChild.id } })
    expect(forbidden.status()).toBe(403)
  } finally {
    await viewer.goto('about:blank')
    try {
      await viewer.request.post('/v1/session/logout', { headers })
    } finally {
      await context.close()
    }
  }
})

test('revoking edit permission while a document is open prevents the pending save', async ({ docs, browser, watchPage, allowProblem }) => {
  const { context, page: editor } = await signedInContext(browser, accountB.email, watchPage)
  const owner = await new Api(docs.request).me()
  const reader = await new Api(editor.request).me()
  const project = await docs.project('revoke while open')
  const grant = `/v1/projects/${project.id}/grants/${reader.id}`
  await call(docs.request, 'PUT', grant, { role: 'EDITOR' })
  docs.track(grant)
  const doc = await docs.create('editable then revoked', { projectId: project.id, visibility: 'RESTRICTED', participants: [{ userId: reader.id, role: 'EDITOR' }], contentMd: 'Original body' })
  try {
    allowProblem(new RegExp(`404 PUT .*${doc.id}/content`))
    // The open page reads the Doc again when it hears that its access changed (or after the refused save): the 404 of that read is the
    // behaviour under test, and which of the two arrives before the test ends depends on the engine's timing.
    allowProblem(new RegExp(`404 GET [^ ]*/v1/docs/${doc.id}$`))
    allowProblem(/Failed to load resource: the server responded with a status of 404/)
    await editor.goto(`/w/${docs.workspace}/projects/${project.id}/docs?doc=${doc.id}`)
    await editor.getByRole('button', { name: 'Edit', exact: true }).click()
    const body = editor.locator('[data-doc-editor] textarea.md-textarea')
    await expect(body).toHaveValue('Original body')
    await body.fill('A change after the owner removes access')
    await call(docs.request, 'PUT', `/v1/docs/${doc.id}/participants`, { participants: [{ userId: owner.id, role: 'MANAGER' }] })
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(editor.getByRole('alert')).toBeVisible()
    expect((await call<{ contentMd: string }>(docs.request, 'GET', `/v1/docs/${doc.id}`)).contentMd).toBe('Original body')
    const denied = await editor.request.get(`/v1/docs/${doc.id}`)
    expect(denied.status()).toBe(404)
  } finally {
    await editor.goto('about:blank')
    try { await editor.request.post('/v1/session/logout', { headers }) } finally { await context.close() }
  }
})
