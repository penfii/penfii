import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-100 (Docs on Markdown): the switched flows in a real browser. Every page and template here is made for the test
// (`e2e-pfi100-*`).
const HEADERS = { 'x-penfii-client': '1' }

async function call<T>(request: APIRequestContext, method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.ok(), `${method} ${path} -> ${response.status()}: ${text}`).toBe(true)
  return (text ? JSON.parse(text) : undefined) as T
}

type Doc = { id: string; revisionNo: number; contentMd: string }

async function makeDoc(request: APIRequestContext, workspaceId: string, title: string, contentMd: string): Promise<Doc> {
  return call<Doc>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title, visibility: 'WORKSPACE', contentMd })
}

const docPath = (workspaceId: string, id: string) => `/w/${workspaceId}/docs?doc=${id}`
const unique = () => `${Date.now()}-${randomUUID().slice(0, 6)}`

/** How far the scrolling box that holds the page body is scrolled. */
function scrolledBy(page: Page): Promise<number> {
  return page.locator('.doc-content').evaluate((element) => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY
      if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node.scrollTop
    }
    return document.scrollingElement?.scrollTop ?? 0
  })
}

const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

test.describe('PFI-100 Docs on Markdown', () => {
  test('"+ New document": sharing the draft with a Project proposes that Project as its place, and the page is made there', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-pfi100-place-${unique()}`)
    const title = `e2e-pfi100-place-${unique()}`
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs`)
    await page.locator('.workspace-nav').getByRole('button', { name: 'New document' }).click()
    await page.getByRole('textbox', { name: 'Title (required)' }).fill(title)
    await page.locator('.doc-draft-bar').getByRole('button', { name: 'Save', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Who can see this?' })
    const place = dialog.getByRole('combobox', { name: 'Place' })
    await expect(place).toHaveValue('')
    await dialog.getByRole('radio', { name: 'A Project' }).check()
    await dialog.getByRole('combobox', { name: 'Project', exact: true }).selectOption(project.id)
    await expect(place).toHaveValue(project.id)
    await expect(dialog.getByRole('status')).toContainText('proposed as the place')
    const made = page.waitForResponse((answer) => answer.request().method() === 'POST' && new URL(answer.url()).pathname === `/v1/workspaces/${workspaceId}/docs`)
    await dialog.getByRole('button', { name: 'Save and create' }).click()
    const doc = await (await made).json() as { id: string; projectId: string | null; visibility: string }
    expect(doc.projectId).toBe(project.id)
    expect(doc.visibility).toBe('PROJECT')
    // The page sits under its Project in the list, not under "No project".
    await page.goto(`/w/${workspaceId}/projects/${project.id}/docs`)
    await expect(page.getByText(title).first()).toBeVisible()
  })

  test('a Version is created, the page edited, and the Version restored by the server as a new revision (the page as it was is kept as a Version)', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const doc = await makeDoc(request, workspaceId, `e2e-pfi100-version-${unique()}`, 'first body\n')
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    const content = page.locator('.doc-content')
    await expect(content).toContainText('first body')

    await page.getByRole('button', { name: 'Create version' }).click()
    await expect(page.getByText('Created Version 1')).toBeVisible()

    await page.getByRole('button', { name: 'Edit', exact: true }).first().click()
    await page.getByRole('textbox', { name: 'Document body' }).fill('second body\n')
    // Save keeps the writer in the text (M39); Finish editing returns to reading.
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.locator('#doc-edit-status')).toHaveText(/^Saved · /)
    await expect(page.getByRole('textbox', { name: 'Document body' })).toBeFocused()
    await page.getByRole('button', { name: 'Finish editing' }).click()
    await expect(content).toContainText('second body')
    expect((await api.doc(doc.id)).contentMd).toBe('second body\n')

    await page.getByRole('button', { name: 'History' }).click()
    await page.getByRole('button', { name: 'View' }).first().click()
    await expect(page.locator('.doc-history-preview')).toContainText('first body')
    await page.getByRole('button', { name: 'Restore' }).click()
    // Restore asks first, then the server makes the new revision: no draft is opened and no Save is needed.
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Restore Version 1 now?')
    expect((await api.doc(doc.id)).contentMd).toBe('second body\n')
    const restored = page.waitForResponse((answer) => answer.request().method() === 'POST' && new URL(answer.url()).pathname === `/v1/docs/${doc.id}/versions/1/restore`)
    await dialog.getByRole('button', { name: 'Restore', exact: true }).click()
    const answer = await (await restored).json() as { revisionNo: number; keptVersionNo: number | null; restoredVersionNo: number }
    expect(answer).toMatchObject({ revisionNo: doc.revisionNo + 2, restoredVersionNo: 1, keptVersionNo: 2 })
    await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveCount(0)
    await expect(content).toContainText('first body')
    expect((await api.doc(doc.id)).contentMd).toBe('first body\n')
  })

  test('/template inserts a template into the page being edited', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const source = await makeDoc(request, workspaceId, `e2e-pfi100-template-source-${unique()}`, '## Checklist\n\n- [ ] first step\n')
    const name = `e2e-pfi100-template-${unique()}`
    await call(request, 'POST', `/v1/workspaces/${workspaceId}/doc-templates`, { name, fromDocId: source.id })
    const doc = await makeDoc(request, workspaceId, `e2e-pfi100-template-target-${unique()}`, 'intro\n')

    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click()
    const body = page.getByRole('textbox', { name: 'Document body' })
    await expect(body).toHaveValue('intro\n')
    await body.press('ControlOrMeta+End')
    await body.pressSequentially('/templ')
    await page.getByRole('option', { name: 'Template' }).click()
    await page.getByRole('option', { name }).click()
    await expect(body).toHaveValue(/## Checklist/)
    await expect(body).toHaveValue(/^intro\n/)
    await body.press('ControlOrMeta+Enter')
    await expect(page.locator('.doc-content h2')).toHaveText('Checklist')
    const saved = (await api.doc(doc.id)).contentMd
    expect(saved).toContain('intro')
    expect(saved).toContain('- [ ] first step')
    expect(saved).not.toContain('/templ')
  })

  test('editing a comment that changed meanwhile keeps the text: discarding asks, re-applying marks the overlap, and the settled text saves over the new version (M63)', async ({ page, request, allowProblem }) => {
    // The first Save is refused on purpose (the comment changed): that 409 is the subject of the test.
    allowProblem(/409 PATCH .*\/v1\/docs\/.*\/comments\/|Failed to load resource: the server responded with a status of 409/)
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const doc = await makeDoc(request, workspaceId, `e2e-pfi100-comment-${unique()}`, 'page\n')
    const comment = await call<{ id: string; version: number }>(request, 'POST', `/v1/docs/${doc.id}/comments`, { bodyMd: 'first comment' })

    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    const item = page.locator(`[data-comment-id="${comment.id}"]`)
    await expect(item).toContainText('first comment')
    await item.locator(`[data-edit-comment="${comment.id}"]`).click()
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
    const editor = item.getByRole('textbox', { name: 'Edit' })
    await editor.fill('my edit')

    // Someone else (here: the same person in another tab) edits it first.
    await call(request, 'PATCH', `/v1/docs/${doc.id}/comments/${comment.id}`, { bodyMd: 'changed elsewhere', expectedVersion: comment.version })
    await item.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(item.getByRole('alert')).toContainText('Someone saved first. What you wrote is still here.')
    await expect(editor).toHaveValue('my edit')

    // Discarding asks first; going back keeps every word.
    await item.getByRole('button', { name: 'Discard my changes…' }).click()
    await expect(item).toContainText('Everything you wrote is removed and replaced by the latest text.')
    await item.getByRole('button', { name: 'Go back' }).click()
    await expect(editor).toHaveValue('my edit')

    // Re-applying keeps both sides, marked; a marked text is not saved.
    await item.getByRole('button', { name: 'Re-apply on the latest' }).click()
    await expect(editor).toHaveValue(/<<<<<<< mine[\s\S]*my edit[\s\S]*changed elsewhere[\s\S]*>>>>>>> latest/)
    await item.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(item).toContainText('Settle the marked parts before saving.')

    await editor.fill('my edit')
    await item.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(item.locator('.comment-text')).toHaveText('my edit')
    const list = await call<{ items: Array<{ id: string; bodyMd: string }> }>(request, 'GET', `/v1/docs/${doc.id}/comments`)
    expect(list.items.find((entry) => entry.id === comment.id)?.bodyMd).toBe('my edit')
  })

  test('a task checkbox in the read view cannot be ticked and changes nothing', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const doc = await makeDoc(request, workspaceId, `e2e-pfi100-checkbox-${unique()}`, '- [ ] task one\n- [x] task two\n')
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    const boxes = page.locator('.doc-content input[type="checkbox"]')
    await expect(boxes).toHaveCount(2)
    await expect(boxes.first()).toBeDisabled()
    await boxes.first().click({ force: true })
    await expect(boxes.first()).not.toBeChecked()
    await expect(boxes.nth(1)).toBeChecked()
    const after = await api.doc(doc.id)
    expect(after.revisionNo).toBe(doc.revisionNo)
    expect(after.contentMd).toBe('- [ ] task one\n- [x] task two\n')
  })

  // G1: heading ids carry the page's prefix; a heading link written as `#slug`, and an address with `#slug`, still reach it.
  test('a heading link in the page and an address with a heading both bring that heading into view', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const filler = Array.from({ length: 120 }, (_, index) => `Line ${index + 1} before the details.`).join('\n\n')
    const doc = await makeDoc(request, workspaceId, `e2e-pfi100-anchor-${unique()}`, `# Top\n\n[Jump to details](#details)\n\n${filler}\n\n## Details\n\nThe end.\n`)
    await logIn(page, accountA.email)
    await page.goto(docPath(workspaceId, doc.id))
    const heading = page.locator('.doc-content h2', { hasText: 'Details' })
    await expect(heading).toHaveAttribute('id', `doc-${doc.id}-details`)
    await expect(heading).not.toBeInViewport()
    await page.locator('.doc-content').getByRole('link', { name: 'Jump to details' }).click()
    await expect(heading).toBeInViewport()

    // A fresh load of the address that names the heading (from another screen, so it is not a same-page hash change).
    await page.goto(`/w/${workspaceId}/docs`)
    await page.goto(`${docPath(workspaceId, doc.id)}#details`)
    await expect(page.locator('.doc-content')).toContainText('The end.')
    await expect(heading).toBeInViewport()
  })

  // G6: the new-comment box is focused when a page opens; on a long page that must not scroll the reader away from the top,
  // also when the page comes back from the cache (its renderer already loaded) and is drawn at once.
  test('a long page opens at its top, also when it comes back from the cache', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const paragraphs = Array.from({ length: 150 }, (_, index) => `Paragraph ${index + 1} of a long page.`).join('\n\n')
    const long = await makeDoc(request, workspaceId, `e2e-pfi100-long-${unique()}`, `# Top\n\n${paragraphs}\n`)
    const otherTitle = `e2e-pfi100-other-${unique()}`
    await makeDoc(request, workspaceId, otherTitle, 'other page\n')
    await logIn(page, accountA.email)

    const atTop = async () => {
      await expect(page.locator('.doc-content')).toContainText('Paragraph 150 of a long page.')
      await expect(page.getByRole('textbox', { name: /Write a comment/ })).toBeAttached()
      await twoFrames(page)
      expect(await scrolledBy(page)).toBe(0)
    }
    await page.goto(docPath(workspaceId, long.id))
    await atTop()
    // To another page inside the app, then back: the long page is drawn from the cache.
    await page.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: otherTitle }).click()
    await expect(page.locator('.doc-content')).toContainText('other page')
    await page.goBack()
    await atTop()
  })
})
