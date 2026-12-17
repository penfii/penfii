import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, signedInContext } from '../support/api'
import { expect, test } from '../support/test'

// PFI-129: two people change the same two paragraphs of one Doc. The later save is refused; "Re-apply on top of latest" puts the
// writer's text on the latest with both sides marked where they overlap. The count of marked parts and the buttons that walk
// them stay in a bar under the editor's tabs and tools (they stick while the text scrolls), the caret goes to the first mark,
// and the page says once that the parts were marked and once that the last one was settled. The Doc is made for the test.
const admin = process.env.E2E_MU_ADMIN ?? 'mu-admin@example.test'

const filler = (label: string) => Array.from({ length: 70 }, (_, i) => `${label} filler line ${i + 1}.`).join('\n\n')

async function newDoc(request: APIRequestContext, contentMd: string) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-pfi129 ${randomUUID().slice(0, 6)}`
  const doc = await api.createDoc(workspaceId, title)
  const saved = await request.put(`/v1/docs/${doc.id}/content`, { headers: { 'x-penfii-client': '1' }, data: { expectedRevisionNo: doc.revisionNo, title, contentMd } })
  expect(saved.ok()).toBe(true)
  return { api, workspaceId, docId: doc.id }
}

const editor = (page: Page) => page.locator('[data-doc-editor] textarea.md-textarea')
const bar = (page: Page) => page.locator('[data-doc-marks]')
const said = (page: Page) => page.locator('[data-doc-announce]')

async function save(page: Page, docId: string) {
  const response = page.waitForResponse((answer) => answer.request().method() === 'PUT' && new URL(answer.url()).pathname === `/v1/docs/${docId}/content`)
  await editor(page).press('ControlOrMeta+Enter')
  return (await response).status()
}

/** Where line `n` (0-based) of the text starts, so the caret can be compared with a mark. */
const lineStart = (text: string, n: number) => text.split('\n').slice(0, n).reduce((sum, line) => sum + line.length + 1, 0)
const markLines = (text: string) => text.split('\n').flatMap((line, n) => (line.startsWith('<<<<<<< My changes') ? [n] : []))
const caret = (page: Page) => editor(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)

test('two people change the same two paragraphs: the bar counts the marked parts, walks them, sticks, and says when all are settled', async ({ page, request, browser, watchPage, allowProblem }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const start = ['Intro.', filler('Top'), 'Paragraph A: original.', filler('Middle'), 'Paragraph B: original.', filler('End'), 'Closing.'].join('\n\n')
  const { workspaceId, docId, api } = await newDoc(request, start)
  const address = `/w/${workspaceId}/docs?doc=${docId}`
  await logIn(page, accountA.email)
  await page.goto(address)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(page)).toHaveValue(start)
  const { context, page: theirs } = await signedInContext(browser, admin, watchPage)
  await theirs.goto(address)
  await theirs.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(theirs)).toHaveValue(start)

  // The other person changes both paragraphs and saves first.
  await editor(theirs).fill(start.replace('Paragraph A: original.', 'Paragraph A: theirs.').replace('Paragraph B: original.', 'Paragraph B: theirs.'))
  expect(await save(theirs, docId)).toBe(200)

  // Mine change the same two paragraphs another way: refused, then re-applied with both marked.
  const mine = start.replace('Paragraph A: original.', 'Paragraph A: mine.').replace('Paragraph B: original.', 'Paragraph B: mine.')
  await editor(page).fill(mine)
  allowProblem(/409 PUT .*\/v1\/docs\/[^ ]+\/content/)
  allowProblem(/console\.error: Failed to load resource: the server responded with a status of 409/)
  expect(await save(page, docId)).toBe(409)
  await page.getByRole('region', { name: 'Someone else saved this page first' }).getByRole('button', { name: 'Re-apply on top of latest' }).click()

  // Two marked parts, said in the bar and (once) by the page; the caret is on the first mark and the editor has the focus.
  await expect(bar(page)).toContainText('2 overlapping part(s) are marked in the text.')
  await expect(said(page)).toHaveText('2 overlapping part(s) are marked. Moved to the first one.')
  let marks = markLines(await editor(page).inputValue())
  expect(marks).toHaveLength(2)
  await expect(editor(page)).toBeFocused()
  expect(await caret(page)).toBe(lineStart(await editor(page).inputValue(), marks[0]!))
  // The bar is under the tabs and tools and stays in view where the first mark is (far below the top of the text), with its buttons.
  await expect(bar(page)).toBeInViewport()
  await expect(bar(page).getByRole('button', { name: 'Go to first' })).toBeInViewport()
  await expect(bar(page).getByRole('button', { name: 'Next' })).toBeInViewport()
  const toolbar = await page.locator('.md-top', { has: bar(page) }).boundingBox()
  const barBox = (await bar(page).boundingBox())!
  expect(barBox.y, 'the bar is inside the sticky top of the editor').toBeGreaterThanOrEqual(toolbar!.y - 1)
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(toolbar!.y + toolbar!.height + 1)

  // Next goes to the second mark, Go to first back to the first; the caret is on the mark and the focus is the editor's.
  await bar(page).getByRole('button', { name: 'Next' }).click()
  await expect.poll(() => caret(page)).toBe(lineStart(await editor(page).inputValue(), marks[1]!))
  await expect(editor(page)).toBeFocused()
  await bar(page).getByRole('button', { name: 'Go to first' }).click()
  await expect.poll(() => caret(page)).toBe(lineStart(await editor(page).inputValue(), marks[0]!))

  // Settling the first part (keeping mine) leaves one: the bar follows the text and says nothing more.
  const settle = (text: string, keep: 'mine' | 'theirs') => text.replace(/<<<<<<< My changes\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> Latest[^\n]*/, (_all, a: string, b: string) => (keep === 'mine' ? a : b))
  await editor(page).fill(settle(await editor(page).inputValue(), 'mine'))
  await expect(bar(page)).toContainText('1 overlapping part(s) are marked in the text.')
  await expect(said(page)).toHaveText('')
  marks = markLines(await editor(page).inputValue())
  expect(marks).toHaveLength(1)
  await expect(bar(page)).toBeVisible()

  // The last one settled: the bar goes, the page says so once, and the text saves.
  await editor(page).fill(settle(await editor(page).inputValue(), 'theirs'))
  await expect(bar(page)).toHaveCount(0)
  await expect(said(page)).toHaveText('All overlapping parts are settled.')
  expect(await save(page, docId)).toBe(200)
  const stored = (await api.doc(docId)).contentMd
  expect(stored).toContain('Paragraph A: mine.')
  expect(stored).toContain('Paragraph B: theirs.')
  expect(stored).not.toContain('<<<<<<<')
  await context.close()
})
