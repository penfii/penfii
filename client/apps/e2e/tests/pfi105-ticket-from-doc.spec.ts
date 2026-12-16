import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-105: a Ticket made from a Doc line or selection, or from a Doc comment, in the common create form. Everything here is
// made for the test (`e2e-pfi105-*`).
const HEADERS = { 'x-penfii-client': '1' }

async function call<T>(request: APIRequestContext, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.ok(), `${method} ${path} -> ${response.status()}: ${text}`).toBe(true)
  return (text ? JSON.parse(text) : undefined) as T
}

type Doc = { id: string; revisionNo: number; contentMd: string }
const unique = () => randomUUID().slice(0, 6)

async function makeDoc(request: APIRequestContext, workspaceId: string, title: string, contentMd: string, scope: { projectId?: string; restricted?: boolean } = {}): Promise<Doc> {
  const scoped = scope.projectId ? { visibility: 'PROJECT', scopeProjectId: scope.projectId, projectId: scope.projectId } : { visibility: scope.restricted ? 'RESTRICTED' : 'WORKSPACE' }
  return call<Doc>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title, contentMd, ...scoped })
}

const docPath = (workspaceId: string, id: string) => `/w/${workspaceId}/docs?doc=${id}`

/** Selects the text of the page-body element that holds `wanted`, the way a triple-click on a line does. */
async function select(page: Page, wanted: string) {
  await expect(page.locator('.doc-content')).toContainText(wanted)
  await page.locator('.doc-content').evaluate((root, text) => {
    const found = Array.from(root.querySelectorAll('p, li, h1, h2, h3')).find((element) => (element.textContent ?? '').includes(text))
    if (!found) throw new Error(`text not found: ${text}`)
    const range = document.createRange()
    range.selectNodeContents(found)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, wanted)
}

const form = (page: Page) => page.locator('.create-form')
const titleBox = (page: Page) => form(page).getByRole('textbox', { name: /^Title/ })
const createButton = (page: Page) => form(page).getByRole('button', { name: /^Create/ }).last()

async function madeWith(request: APIRequestContext, projectId: string, tag: string, count: number): Promise<Array<{ id: string; title: string }>> {
  await expect.poll(async () => (await ticketsOf(request, projectId)).filter((ticket) => ticket.title.includes(tag)).length, { timeout: 15_000 }).toBe(count)
  return (await ticketsOf(request, projectId)).filter((ticket) => ticket.title.includes(tag))
}

async function ticketsOf(request: APIRequestContext, projectId: string): Promise<Array<{ id: string; title: string }>> {
  const board = await call<{ columns: Array<{ tickets: Array<{ id: string; title: string }> }> }>(request, 'GET', `/v1/projects/${projectId}/board`)
  return board.columns.flatMap((column) => column.tickets)
}

async function descriptionOf(request: APIRequestContext, ticketId: string): Promise<string> {
  return (await call<{ descriptionMd: string }>(request, 'GET', `/v1/tickets/${ticketId}`)).descriptionMd
}

test.describe('from the page body', () => {
  test('a selection becomes a Ticket in the Doc\'s Project with title, quote and a link back; the Doc stays as it was and the person stays on it', async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const project = await owner.createProject(workspaceId, `e2e-pfi105-p-${tag}`)
    const title = `e2e-pfi105-minutes-${tag}`
    const doc = await makeDoc(request, workspaceId, title, `# Notes\n\nIntro line.\n\nAsk Dana # to *book* the room ${tag}\n\nEnd.\n`, { projectId: project.id })
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    await expect(page.locator('.doc-content')).toContainText(`book the room ${tag}`)
    await select(page, `Ask Dana # to book the room ${tag}`)
    await page.screenshot({ path: test.info().outputPath('desktop-selection.png') })
    await page.getByRole('button', { name: 'Create ticket from selection' }).click()

    await expect(titleBox(page)).toHaveValue(`Ask Dana # to book the room ${tag}`)
    await expect(form(page).getByRole('combobox', { name: 'Project' })).toHaveValue(project.id)
    await page.screenshot({ path: test.info().outputPath('desktop-create.png') })
    await createButton(page).click()
    // The person stays on the page; the toast names the Ticket and opens it on request.
    await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
    await expect.poll(() => new URL(page.url()).searchParams.get('panel')).toBeNull()
    await expect(page.locator('.doc-content')).toContainText(`book the room ${tag}`)

    const made = await madeWith(request, project.id, tag, 1)
    const description = await descriptionOf(request, made[0]!.id)
    expect(description).toContain(`> Ask Dana # to book the room ${tag}`)
    // The server writes a Doc link with its neutral label; the reference itself is what counts.
    expect(description).toContain(`](penfii:doc/${doc.id})`)
    // Nothing was written into the Doc, and the link counts as a real reference for someone who may read it.
    expect((await owner.doc(doc.id)).revisionNo).toBe(doc.revisionNo)
    const refs = await call<{ items: Array<{ title: string }> }>(request, 'GET', `/v1/docs/${doc.id}/references?kind=TICKET`)
    expect(refs.items.map((item) => item.title)).toContain(made[0]!.title)
    await page.getByRole('button', { name: 'Open ticket' }).click()
    await expect(page.getByRole('heading', { name: made[0]!.title })).toBeVisible()
  })

  test('with the keyboard: Alt+Shift+T on a selection opens the form, and Cancel returns to the page with the selection and the scroll as they were', async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const project = await owner.createProject(workspaceId, `e2e-pfi105-k-${tag}`)
    const filler = Array.from({ length: 60 }, (_, index) => `Filler paragraph ${index} of the long page.`).join('\n\n')
    const doc = await makeDoc(request, workspaceId, `e2e-pfi105-long-${tag}`, `${filler}\n\nPick this sentence ${tag} please.\n\n${filler}\n`, { projectId: project.id })
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    const sentence = `Pick this sentence ${tag} please.`
    await page.getByText(sentence).scrollIntoViewIfNeeded()
    await select(page, sentence)
    const scrolled = () => page.evaluate(() => Array.from(document.querySelectorAll('*')).map((el) => Math.round((el as HTMLElement).scrollTop)).filter((top) => top > 0))
    const scrollBefore = await scrolled()
    expect(scrollBefore.length).toBeGreaterThan(0)
    await page.keyboard.press('Alt+Shift+T')
    await expect(titleBox(page)).toHaveValue(sentence)
    await titleBox(page).fill('typed and then cancelled')
    await form(page).getByRole('button', { name: 'Go back' }).click()
    await expect(form(page)).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe(sentence)
    await expect.poll(scrolled).toEqual(scrollBefore)
    expect(await ticketsOf(request, project.id)).toHaveLength(0)
  })
})

test.describe('from a comment', () => {
  test('the comment menu makes a Ticket quoting the comment, linking the comment by its own address, and the link finds it again', async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const project = await owner.createProject(workspaceId, `e2e-pfi105-c-${tag}`)
    const doc = await makeDoc(request, workspaceId, `e2e-pfi105-comments-${tag}`, 'Body.\n', { projectId: project.id })
    const comment = await call<{ id: string }>(request, 'POST', `/v1/docs/${doc.id}/comments`, { bodyMd: `Please renew the licence ${tag}\n\nbefore Friday` })
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    const item = page.locator(`[data-comment-id="${comment.id}"]`)
    await item.getByRole('button', { name: /^More actions for/ }).click()
    await page.getByRole('menuitem', { name: 'Create ticket' }).click()
    await expect(titleBox(page)).toHaveValue(`Please renew the licence ${tag}`)
    await createButton(page).click()
    await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
    const made = await madeWith(request, project.id, tag, 1)
    const description = await descriptionOf(request, made[0]!.id)
    expect(description).toContain(`> Please renew the licence ${tag}`)
    expect(description).toContain(`/w/${workspaceId}/docs?doc=${doc.id}&comment=${comment.id}`)
    // The comment is not changed and holds no mark of the Ticket.
    const list = await call<{ items: Array<{ id: string; bodyMd: string; version: number }> }>(request, 'GET', `/v1/docs/${doc.id}/comments`)
    expect(list.items.find((entry) => entry.id === comment.id)).toMatchObject({ bodyMd: `Please renew the licence ${tag}\n\nbefore Friday`, version: 1 })
    // The link leads back to the comment.
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}&comment=${comment.id}`)
    await expect(item).toBeInViewport()
    // Edit and Delete are in the same menu, for the author.
    await item.getByRole('button', { name: /^More actions for/ }).click()
    await expect(page.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toBeVisible()
  })
})

test.describe('audience', () => {
  test('a Project wider than the Doc gets none of its text and says why; typed text stays; a safe Project takes it, and it can be taken again', async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const wide = await owner.createProject(workspaceId, `e2e-pfi105-wide-${tag}`)
    const narrow = await owner.createProject(workspaceId, `e2e-pfi105-narrow-${tag}`)
    const other = await owner.newPerson(workspaceId, 'pfi105')
    const otherId = (await (await apiAs(request, other.email)).me()).id
    await apiAs(request, accountA.email)
    await call(request, 'PUT', `/v1/projects/${wide.id}/grants/${otherId}`, { role: 'VIEWER' })
    // A page only its owner reads: the Project that another person reads is wider.
    const doc = await makeDoc(request, workspaceId, `e2e-pfi105-private-${tag}`, `Secret plan ${tag}\n`, { restricted: true })
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    await expect(page.locator('.doc-content')).toContainText(`Secret plan ${tag}`)
    await select(page, `Secret plan ${tag}`)
    await page.getByRole('button', { name: 'Create ticket from selection' }).click()
    // The page belongs to no Project: the person chooses where the Ticket goes first.
    await page.locator('.create-form select').selectOption({ label: `e2e-pfi105-wide-${tag}` })
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(form(page).getByText(/cannot read the Doc, so the automatic title, quote and source were left out/)).toBeVisible()
    await expect(titleBox(page)).toHaveValue('')
    await expect(form(page)).not.toContainText(`Secret plan ${tag}`)
    await page.screenshot({ path: test.info().outputPath('desktop-wider.png') })
    await titleBox(page).fill(`my own title ${tag}`)
    // Another target, read by the owner alone: the Doc's text is available again, beside what was typed.
    await form(page).getByRole('combobox', { name: 'Project' }).selectOption({ label: `e2e-pfi105-narrow-${tag}` })
    await expect(titleBox(page)).toHaveValue(`my own title ${tag}`)
    // The safe target takes the Doc's text by itself, beside what was typed.
    await expect(form(page).locator('.md-editor')).toContainText(`Secret plan ${tag}`, { timeout: 15_000 })
    await expect(titleBox(page)).toHaveValue(`my own title ${tag}`)
    await createButton(page).click()
    await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
    const made = await madeWith(request, narrow.id, tag, 1)
    expect(await descriptionOf(request, made[0]!.id)).toContain(`> Secret plan ${tag}`)
    expect(await ticketsOf(request, wide.id)).toHaveLength(0)
  })

  test('the Project became wider after the form was opened: the server refuses, the text is taken out, what was typed stays, and creating again works without it', async ({ page, request, allowProblem }) => {
    allowProblem(/422/)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const project = await owner.createProject(workspaceId, `e2e-pfi105-grow-${tag}`)
    const doc = await makeDoc(request, workspaceId, `e2e-pfi105-grow-doc-${tag}`, `Narrow text ${tag}\n`, { projectId: project.id })
    const later = await owner.newPerson(workspaceId, 'pfi105-late')
    const laterId = (await (await apiAs(request, later.email)).me()).id
    await apiAs(request, accountA.email)
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    await select(page, `Narrow text ${tag}`)
    await page.getByRole('button', { name: 'Create ticket from selection' }).click()
    await expect(titleBox(page)).toHaveValue(`Narrow text ${tag}`)
    // Someone is added to the Project; the Doc is for the Project's people (PROJECT scope), so they read it too: widen the
    // Doc's reach the other way by making the Doc private instead.
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${laterId}`, { role: 'VIEWER' })
    await call(request, 'PUT', `/v1/docs/${doc.id}/visibility`, { visibility: 'RESTRICTED' })
    await createButton(page).click()
    await expect(form(page)).toContainText(/cannot go into this Project|left out/)
    await expect(titleBox(page)).toHaveValue('')
    await titleBox(page).fill(`typed after refusal ${tag}`)
    await createButton(page).click()
    await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
    const made = await madeWith(request, project.id, tag, 1)
    expect(await descriptionOf(request, made[0]!.id)).not.toContain(`Narrow text ${tag}`)
  })
})

test.describe('failure, retry and double submit', () => {
  test('a failed create keeps everything; Create pressed twice makes one Ticket; the retry makes it once', async ({ page, request, allowProblem }) => {
    allowProblem(/500/)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const project = await owner.createProject(workspaceId, `e2e-pfi105-f-${tag}`)
    const doc = await makeDoc(request, workspaceId, `e2e-pfi105-fail-${tag}`, `Flaky line ${tag}\n`, { projectId: project.id })
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    await select(page, `Flaky line ${tag}`)
    await page.getByRole('button', { name: 'Create ticket from selection' }).click()
    await expect(titleBox(page)).toHaveValue(`Flaky line ${tag}`)
    await titleBox(page).fill(`Flaky line ${tag} edited`)
    let failures = 1
    await page.route(`**/v1/projects/${project.id}/tickets`, async (route) => {
      if (route.request().method() === 'POST' && failures > 0) {
        failures -= 1
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'boom' }) })
      } else await route.continue()
    })
    await createButton(page).click()
    await expect(form(page).getByRole('alert').filter({ hasText: /./ }).first()).toBeVisible()
    await expect(titleBox(page)).toHaveValue(`Flaky line ${tag} edited`)
    await expect(form(page).locator('.md-editor')).toContainText(`Flaky line ${tag}`)
    await createButton(page).dblclick()
    await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
    await madeWith(request, project.id, tag, 1)
  })
})

test.describe('access taken away', () => {
  test('a reader who loses the Doc before creating gets the Ticket without it, and nothing about the Doc', async ({ page, request, allowProblem }) => {
    allowProblem(/400|404|422/)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = unique()
    const project = await owner.createProject(workspaceId, `e2e-pfi105-r-${tag}`)
    const reader = await owner.newPerson(workspaceId, 'pfi105-reader')
    const readerId = (await (await apiAs(request, reader.email)).me()).id
    await apiAs(request, accountA.email)
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${readerId}`, { role: 'EDITOR' })
    const doc = await makeDoc(request, workspaceId, `e2e-pfi105-revoke-${tag}`, `Revocable line ${tag}\n`, { projectId: project.id })
    await logIn(page, reader.email)
    await page.goto(docPath(workspaceId, doc.id))
    await select(page, `Revocable line ${tag}`)
    await page.getByRole('button', { name: 'Create ticket from selection' }).click()
    await expect(titleBox(page)).toHaveValue(`Revocable line ${tag}`)
    // The Doc stops being the Project's: only its owner reads it now.
    await call(request, 'PUT', `/v1/docs/${doc.id}/visibility`, { visibility: 'RESTRICTED' })
    await createButton(page).click()
    await expect(form(page)).toContainText(/Doc/)
    await expect(titleBox(page)).toHaveValue('')
    await expect(form(page)).not.toContainText(`Revocable line ${tag}`)
  })
})
