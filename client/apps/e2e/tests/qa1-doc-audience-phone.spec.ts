import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// S15 (phone pass): a Doc that is made private while a person has it open with an unsaved edit on a phone. The page of the
// person who lost it says so at once (no reload), keeps their own text, and shows nothing of the page afterwards, not even
// what the owner saves next. The server side of every cause is `doc_audience.rs`; this is what a touch screen shows.

async function call(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<void> {
  const response = await request.fetch(path, { method, headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  expect(response.status(), `${method} ${path}: ${await response.text()}`).toBeLessThan(300)
}

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
test.skip(({ browserName }) => browserName === 'firefox', 'Playwright does not emulate a mobile device in Firefox')

test('a Doc made private while it is open with an unsaved edit on a phone says so at once and keeps the person’s text', async ({ browser, request, watchPage, allowProblem }) => {
  allowProblem(/404 GET .*\/v1\/docs\/|Failed to load resource/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const title = `QA phone audience ${randomUUID().slice(0, 5)}`
  const doc = await owner.createDoc(workspaceId, title)

  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const reader = await context.newPage()
  watchPage(reader)
  await logIn(reader, accountB.email)
  await reader.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  // The push bar's title is the screen's level-1 heading. The Doc's own <h1> is announced one level down (aria-level 2), but
  // Playwright's `level` option reads the tag, not aria-level, so it cannot tell them apart: name the bar and count the rest.
  await expect(reader.getByRole('banner').getByRole('heading', { name: title })).toBeVisible()
  await expect(reader.locator('h1:not([aria-level])')).toHaveCount(1)
  await reader.getByRole('button', { name: 'Edit', exact: true }).tap()
  const draft = 'unsaved phone draft'
  // The editor loads lazily: the comment box has the same class, so the Doc's own editor is named by its place.
  await reader.locator('[data-doc-editor] textarea.md-textarea').fill(draft)
  await expect(reader.getByRole('status').filter({ hasText: 'Unsaved changes' })).toBeVisible()
  // Give the page's socket a moment to open before the change.
  await reader.waitForTimeout(1500)

  // The owner makes the page private: the phone's page says so without a reload, keeps the typed text and shows nothing of the page.
  await call(request, 'PUT', `/v1/docs/${doc.id}/visibility`, { visibility: 'RESTRICTED' })
  await expect(reader.getByRole('heading', { name: 'This page cannot be opened' })).toBeVisible()
  await expect(reader.getByRole('textbox', { name: 'Your text' })).toHaveValue(draft)
  await expect(reader.getByRole('heading', { name: title })).toHaveCount(0)

  // What the owner saves after that never reaches the page.
  const current = await owner.doc(doc.id)
  const secret = `saved after it was made private ${randomUUID().slice(0, 5)}`
  await call(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: current.revisionNo, title: current.title, contentMd: secret })
  await reader.waitForTimeout(2000)
  await expect(reader.getByText(secret)).toHaveCount(0)
  await expect(reader.getByRole('textbox', { name: 'Your text' })).toHaveValue(draft)
  await context.close()
})
