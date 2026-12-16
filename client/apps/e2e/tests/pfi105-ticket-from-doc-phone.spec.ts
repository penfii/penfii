import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-105 on a phone: the selection pair sits below the selection (the native handles stay usable), the form is the
// existing full-screen create flow, and Back returns to the Doc with what was typed kept. Skipped in Firefox, which cannot
// emulate a mobile device in Playwright.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
test.skip(({ browserName }) => browserName === 'firefox', 'Playwright does not emulate a mobile device in Firefox')

const HEADERS = { 'x-penfii-client': '1' }

async function call<T>(request: APIRequestContext, method: 'GET' | 'POST', path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.ok(), `${method} ${path} -> ${response.status()}: ${text}`).toBe(true)
  return (text ? JSON.parse(text) : undefined) as T
}

async function select(page: Page, wanted: string) {
  await expect(page.locator('.doc-content')).toContainText(wanted)
  await page.locator('.doc-content').evaluate((root, text) => {
    const found = Array.from(root.querySelectorAll('p, li')).find((element) => (element.textContent ?? '').includes(text))
    if (!found) throw new Error(`text not found: ${text}`)
    const range = document.createRange()
    range.selectNodeContents(found)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, wanted)
}

test('a selection and a comment make a Ticket on a phone; Back returns to the Doc with the typed text kept', async ({ page, request }) => {
  test.setTimeout(60_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `e2e-pfi105-ph-${tag}`)
  const doc = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, {
    title: `e2e-pfi105-phone-${tag}`, visibility: 'PROJECT', scopeProjectId: project.id, projectId: project.id, contentMd: `Phone line ${tag}\n`,
  })
  const comment = await call<{ id: string }>(request, 'POST', `/v1/docs/${doc.id}/comments`, { bodyMd: `Phone comment ${tag}` })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  const form = page.locator('.create-form')

  await select(page, `Phone line ${tag}`)
  const toolbar = page.getByRole('toolbar', { name: 'Create ticket from selection' })
  await expect(toolbar).toBeVisible()
  // Below the selection, so the native handles and menu are not covered.
  const selected = await page.evaluate(() => window.getSelection()!.getRangeAt(0).getBoundingClientRect().bottom)
  expect((await toolbar.boundingBox())!.y).toBeGreaterThan(selected)
  await page.screenshot({ path: test.info().outputPath(`phone-selection.png`) })
  await toolbar.getByRole('button', { name: 'Create ticket from selection' }).tap()
  await expect(form.getByRole('textbox', { name: /^Title/ })).toHaveValue(`Phone line ${tag}`)
  await form.getByRole('textbox', { name: /^Title/ }).fill(`typed on a phone ${tag}`)
  await page.screenshot({ path: test.info().outputPath(`phone-create.png`) })
  // Back leaves the form (what was typed is kept as a draft) and shows the Doc again; no Ticket was made.
  await page.goBack()
  await expect(form).toHaveCount(0)
  await expect(page.locator('.doc-content')).toContainText(`Phone line ${tag}`)
  const board = await call<{ columns: Array<{ tickets: unknown[] }> }>(request, 'GET', `/v1/projects/${project.id}/board`)
  expect(board.columns.flatMap((column) => column.tickets)).toHaveLength(0)

  // The comment's menu is a sheet on a phone.
  const item = page.locator(`[data-comment-id="${comment.id}"]`)
  await item.getByRole('button', { name: /^More actions for/ }).tap()
  // The sheet is a dialog; the selection pair (still shown, the selection was restored) is behind it.
  await page.getByRole('dialog', { name: /^More actions for/ }).getByRole('button', { name: 'Create ticket' }).tap()
  await expect(form.getByRole('textbox', { name: /^Title/ })).toHaveValue(`Phone comment ${tag}`)
  await form.getByRole('button', { name: /^Create/ }).last().tap()
  await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
  await expect(page.locator('.doc-content')).toContainText(`Phone line ${tag}`)
  await page.screenshot({ path: test.info().outputPath(`phone-created.png`) })
})
