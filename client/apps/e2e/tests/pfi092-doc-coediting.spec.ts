import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn, signedInContext } from '../support/api'
import { expect, test } from '../support/test'

// PFI-092 #3: what the Doc page keeps when two people edit one Doc, and that a table- and code-heavy Doc saved from the
// browser comes back the same. The Doc is made for the test (`e2e-pfi092-*`). The second person is the workspace admin of
// the multi-user seed.
const admin = process.env.E2E_MU_ADMIN ?? 'mu-admin@example.test'

async function newDoc(request: APIRequestContext, contentMd: string) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-pfi092 ${randomUUID().slice(0, 6)}`
  const doc = await api.createDoc(workspaceId, title)
  const saved = await request.put(`/v1/docs/${doc.id}/content`, {
    headers: { 'x-penfii-client': '1' },
    data: { expectedRevisionNo: doc.revisionNo, title, contentMd },
  })
  expect(saved.ok()).toBe(true)
  return { api, workspaceId, docId: doc.id, title }
}

const editor = (page: Page) => page.locator('[data-doc-editor] textarea.md-textarea')
const content = (page: Page) => page.locator('.doc-content')

/** Saves and finishes (Ctrl+Enter, M39): a save that worked returns to reading; a refused one stays in the draft. */
async function save(page: Page, docId: string) {
  const response = page.waitForResponse((answer) => answer.request().method() === 'PUT' && new URL(answer.url()).pathname === `/v1/docs/${docId}/content`)
  await editor(page).press('ControlOrMeta+Enter')
  return (await response).status()
}

test('two people edit one Doc: the later save is refused, the draft is kept, and the other change can be loaded', async ({ page, request, browser, watchPage, allowProblem }) => {
  const start = 'Intro paragraph.\n\nFirst paragraph, owned by nobody.\n\nSecond paragraph, owned by nobody.'
  const { api, workspaceId, docId } = await newDoc(request, start)
  const address = `/w/${workspaceId}/docs?doc=${docId}`

  await logIn(page, accountA.email)
  await page.goto(address)
  await expect(content(page)).toContainText('Second paragraph')
  const { context, page: theirs } = await signedInContext(browser, admin, watchPage)
  await theirs.goto(address)
  await expect(content(theirs)).toContainText('Second paragraph')

  // Both open the editor on the same revision.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(page)).toHaveValue(start)
  await theirs.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(theirs)).toHaveValue(start)

  // The other person saves first.
  const theirsChanged = start.replace('First paragraph, owned by nobody.', 'First paragraph, changed by the admin.')
  await editor(theirs).fill(theirsChanged)
  expect(await save(theirs, docId)).toBe(200)
  await expect(content(theirs)).toContainText('changed by the admin')

  // My save is refused: the conflict is said, and my draft stays in the editor, unchanged.
  const mine = start.replace('Second paragraph, owned by nobody.', 'Second paragraph, changed by the owner.')
  await editor(page).fill(mine)
  allowProblem(/409 PUT .*\/v1\/docs\/[^ ]+\/content/)
  allowProblem(/console\.error: Failed to load resource: the server responded with a status of 409/)
  expect(await save(page, docId)).toBe(409)
  const panel = page.getByRole('region', { name: 'Someone else saved this page first' })
  await expect(panel).toBeVisible()
  await expect(editor(page)).toHaveValue(mine)
  expect((await api.doc(docId)).contentMd).toBe(theirsChanged)

  // M51: my changes go on top of the latest. The two touched different paragraphs, so both stay, unmarked, and save.
  await panel.getByRole('button', { name: 'Re-apply on top of latest' }).click()
  const both = theirsChanged.replace('Second paragraph, owned by nobody.', 'Second paragraph, changed by the owner.')
  await expect(editor(page)).toHaveValue(both)
  expect(await save(page, docId)).toBe(200)
  expect((await api.doc(docId)).contentMd).toBe(both)

  // The other person, reading, sees both changes without reloading.
  await expect(content(theirs)).toContainText('changed by the owner')
  await expect(content(theirs)).toContainText('changed by the admin')
  await context.close()
})

test('X2-11: a hidden reference never costs the writer\'s text: re-applying carries it and the stored link stays', async ({ page, request, allowProblem }) => {
  // The reference points at a Doc only the first person may read; the second person, editing in the browser, sees a token.
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const hidden = await owner.createDoc(workspaceId, `e2e-x211 private ${randomUUID().slice(0, 6)}`, 'RESTRICTED')
  const start = [
    'Intro.', '', 'Middle paragraph, 한국어 문장.', '', `See: [private](penfii:doc/${hidden.id})`, '',
    '| Item | State |', '| --- | --- |', '| Check | Open |', '', 'End.',
  ].join('\n')
  const { docId } = await newDoc(request, start)
  await logIn(page, accountB.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(page)).toHaveValue(/penfii:restricted\//)
  const before = await editor(page).inputValue()
  expect(before).not.toContain(hidden.id)
  const mine = before.replace('Intro.', 'Intro, by Bravo.').replace('Middle paragraph, 한국어 문장.', 'Middle paragraph, 한국어 문장. 브라보가 덧붙임.')
  await editor(page).fill(mine)

  // The owner saves first: the table row and the end change, the reference stays.
  const latest = await owner.doc(docId)
  const theirs = latest.contentMd.replace('| Check | Open |', '| Check | Held |').replace('End.', 'End, by Alpha.')
  const saved = await request.put(`/v1/docs/${docId}/content`, { headers: { 'x-penfii-client': '1' }, data: { expectedRevisionNo: latest.revisionNo, title: latest.title, contentMd: theirs } })
  expect(saved.ok()).toBe(true)

  allowProblem(/409 PUT .*\/v1\/docs\/[^ ]+\/content/)
  allowProblem(/console\.error: Failed to load resource: the server responded with a status of 409/)
  expect(await save(page, docId)).toBe(409)
  // The panel opens (no choice that drops the text), its heading has the focus, and the text is exactly as written.
  const panel = page.getByRole('region', { name: 'Someone else saved this page first' })
  await expect(panel).toBeVisible()
  await expect(panel.getByRole('heading', { name: 'Someone else saved this page first' })).toBeFocused()
  await expect(editor(page)).toHaveValue(mine)
  await panel.getByRole('button', { name: 'Re-apply on top of latest' }).click()
  const merged = await editor(page).inputValue()
  expect(merged).toContain('Intro, by Bravo.')
  expect(merged).toContain('브라보가 덧붙임.')
  expect(merged).toContain('| Check | Held |')
  expect(merged).toContain('End, by Alpha.')
  expect(merged).toMatch(/See: \[restricted\]\(penfii:restricted\/[A-Za-z0-9_-]+\)/)
  expect(merged).not.toContain('<<<<<<<')
  expect(await save(page, docId)).toBe(200)

  // Stored: the real link to the private Doc, both people's changes.
  const stored = (await owner.doc(docId)).contentMd
  // The same stored link as before the conflict (the server keeps its own label form), pointing at the private Doc.
  const link = latest.contentMd.split('\n').find((line) => line.startsWith('See: '))
  expect(link).toContain(`(penfii:doc/${hidden.id})`)
  expect(stored).toContain(link)
  expect(stored).toContain('Intro, by Bravo.')
  expect(stored).toContain('| Check | Held |')
  expect(stored).toContain('End, by Alpha.')
})

test('a table- and code-heavy Doc saved from the browser is stored as typed and renders the same after a reload', async ({ page, request }) => {
  const { api, workspaceId, docId } = await newDoc(request, 'Placeholder.')
  const source = [
    '# Release checklist',
    '',
    '| Step | Owner | Command | Status |',
    '|:-----|:-----:|--------:|--------|',
    '| Build | CI | `make ci` | done |',
    '| Tag | lead | `git tag -s v1.2.3` | **open** |',
    '| Escaped \\| pipe | ops | `a \\| b` | n/a |',
    '| Long cell | team | `docker compose -f compose.yaml -f compose.override.yaml up --build --remove-orphans --wait` | waiting |',
    '',
    '```ts',
    'export function total(items: Array<{ price: number; count: number }>): number {',
    '\treturn items.reduce((sum, item) => sum + item.price * item.count, 0) // <tab> indent & "quotes"',
    '}',
    '```',
    '',
    '- A list with code:',
    '  ```sql',
    '  SELECT id, title FROM tickets WHERE state <> \'DONE\' AND title LIKE \'%<b>%\';',
    '  ```',
    '- and a second table below.',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '```',
    'plain block with <html> & entities, and a very long line that must scroll in its own block instead of widening the page ' + 'x'.repeat(120),
    '```',
  ].join('\n')

  await page.setViewportSize({ width: 1280, height: 720 })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await editor(page).fill(source)
  expect(await save(page, docId)).toBe(200)
  expect((await api.doc(docId)).contentMd).toBe(source)

  const view = content(page)
  await expect(view.locator('table')).toHaveCount(2)
  await expect(view.locator('pre')).toHaveCount(3)
  await expect(view.locator('table').first().locator('tbody tr')).toHaveCount(4)
  await expect(view.locator('table').first().locator('tbody tr').nth(2)).toContainText('Escaped | pipe')
  await expect(view.locator('pre').first()).toContainText('// <tab> indent & "quotes"')
  await expect(view.locator('pre').nth(1)).toContainText("title LIKE '%<b>%'")
  const rendered = async () => view.evaluate((element) => element.innerHTML.replace(/\s(id|data-[a-z-]+)="[^"]*"/g, ''))
  const before = await rendered()
  // The page does not scroll sideways: wide tables and long code lines scroll inside their own block.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)

  await page.reload()
  await expect(view.locator('table')).toHaveCount(2)
  expect(await rendered()).toBe(before)
  // Opening the editor again shows the same source, character for character.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(page)).toHaveValue(source)
})
