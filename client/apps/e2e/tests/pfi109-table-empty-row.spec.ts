import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * PFI-109: the row the add-row tool wrote at the end of a table, left completely empty, is offered for deleting under the writing
 * box (Keep / Delete empty row). The offer never gates Save; the text a person saves is the text in the box; Delete is an ordinary edit
 * with an Undo; a row saved earlier is never offered. The states are screenshotted into the test's output folder.
 */
const TABLE = '| Area | State |\n| --- | --- |\n| Docs | Checked |'
const ROW = '|  |  |'

async function call(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<void> {
  const response = await request.fetch(path, { method, headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  expect(response.status(), `${method} ${path}: ${await response.text()}`).toBeLessThan(300)
}

async function doc(request: APIRequestContext, content: string) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-pfi109 ${randomUUID().slice(0, 6)}`
  const created = await api.createDoc(workspaceId, title)
  await call(request, 'PUT', `/v1/docs/${created.id}/content`, { expectedRevisionNo: created.revisionNo, title, contentMd: content })
  return { api, workspaceId, id: created.id }
}

const editor = (page: Page) => page.locator('[data-doc-editor] textarea.md-textarea')
const offer = (page: Page) => page.getByRole('group', { name: 'The row you just added at the end of the table is empty.' })

/** Puts the caret in the last cell of the last row and presses Tab: the add-row tool. */
async function addRow(page: Page) {
  const box = editor(page)
  await box.click()
  await box.evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(el.value.length - 2, el.value.length - 2) })
  await box.press('Tab')
}

async function open(page: Page, workspaceId: string, id: string) {
  await page.goto(`/w/${workspaceId}/docs?doc=${id}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor(page)).toBeVisible()
}

const sizes = [
  { name: 'wide', width: 1280, height: 800 },
  { name: '390', width: 390, height: 844 },
]
const themes = ['light', 'dark'] as const

for (const size of sizes) {
  test.describe(`${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('a row added with Tab and left empty is offered; ignoring it saves the text as it is', async ({ page, request }, testInfo) => {
      const { workspaceId, id, api } = await doc(request, TABLE)
      await logIn(page, accountA.email)
      await open(page, workspaceId, id)
      await expect(offer(page)).toHaveCount(0)
      await addRow(page)
      await expect(editor(page)).toHaveValue(`${TABLE}\n${ROW}`)
      await expect(offer(page)).toBeVisible()
      await expect(offer(page).getByRole('button', { name: 'Keep' })).toBeVisible()
      await expect(offer(page).getByRole('button', { name: 'Delete empty row' })).toBeVisible()
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme })
        await page.screenshot({ path: testInfo.outputPath(`pfi109-offer-${size.name}-${theme}.png`) })
      }
      await page.emulateMedia({ colorScheme: 'light' })
      // Not a gate: Save goes through with the offer open, and keeps the row exactly as it was.
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect.poll(async () => (await api.doc(id)).contentMd).toBe(`${TABLE}\n${ROW}`)
    })

    test('Delete takes out only that row, with an Undo; the saved text has no row', async ({ page, request }, testInfo) => {
      const { workspaceId, id, api } = await doc(request, `${TABLE}\n\nafter the table`)
      await logIn(page, accountA.email)
      await open(page, workspaceId, id)
      await editor(page).click()
      await editor(page).evaluate((el: HTMLTextAreaElement) => { const at = el.value.indexOf('Checked') + 5; el.setSelectionRange(at, at) })
      await editor(page).press('Tab')
      await expect(editor(page)).toHaveValue(`${TABLE}\n${ROW}\n\nafter the table`)
      await offer(page).getByRole('button', { name: 'Delete empty row' }).click()
      await expect(editor(page)).toHaveValue(`${TABLE}\n\nafter the table`)
      const note = page.getByRole('group', { name: 'Deleted 1 empty row.' })
      await expect(note).toBeVisible()
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme })
        await page.screenshot({ path: testInfo.outputPath(`pfi109-deleted-${size.name}-${theme}.png`) })
      }
      await page.emulateMedia({ colorScheme: 'light' })
      // Undo puts the exact row back, and the offer with it; delete again and save.
      await note.getByRole('button', { name: 'Undo' }).click()
      await expect(editor(page)).toHaveValue(`${TABLE}\n${ROW}\n\nafter the table`)
      await expect(offer(page)).toBeVisible()
      await offer(page).getByRole('button', { name: 'Delete empty row' }).click()
      // The box is back to the saved text byte for byte: nothing to save, and nothing else was touched.
      await expect(editor(page)).toHaveValue(`${TABLE}\n\nafter the table`)
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
      expect((await api.doc(id)).contentMd).toBe(`${TABLE}\n\nafter the table`)
    })

    test('editing a second table and deleting its new empty row leaves the first table\'s saved empty row byte for byte', async ({ page, request }) => {
      const second = '| Owner | Status |\n| --- | --- |\n| Ana | Open |'
      const saved = `${TABLE}\n${ROW}\n\nbetween the tables\n\n${second}`
      const { workspaceId, id, api } = await doc(request, saved)
      await logIn(page, accountA.email)
      await open(page, workspaceId, id)
      await expect(offer(page)).toHaveCount(0)
      // A real edit inside the second table, then the add-row tool at its end.
      await editor(page).click()
      await editor(page).evaluate((el: HTMLTextAreaElement) => { const at = el.value.lastIndexOf('Open'); el.setSelectionRange(at, at + 4) })
      await editor(page).pressSequentially('Closed')
      await addRow(page)
      await expect(editor(page)).toHaveValue(`${TABLE}\n${ROW}\n\nbetween the tables\n\n${second.replace('Open', 'Closed')}\n${ROW}`)
      // Only the new row is offered: the first table's saved empty row is not.
      await expect(offer(page)).toBeVisible()
      await offer(page).getByRole('button', { name: 'Delete empty row' }).click()
      const expected = `${TABLE}\n${ROW}\n\nbetween the tables\n\n${second.replace('Open', 'Closed')}`
      await expect(editor(page)).toHaveValue(expected)
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect.poll(async () => (await api.doc(id)).contentMd).toBe(expected)
      // The read view shows both tables, the first with its empty last row.
      await page.getByRole('button', { name: 'Finish editing' }).click()
      const tables = page.locator('.md-body table')
      await expect(tables).toHaveCount(2)
      await expect(tables.first().locator('tbody tr')).toHaveCount(2)
      await expect(tables.nth(1).locator('tbody tr')).toHaveCount(1)
      await expect(tables.nth(1)).toContainText('Closed')
    })

    test('an empty row that was saved earlier is never offered, and Keep ends the offer for this edit', async ({ page, request }) => {
      const { workspaceId, id } = await doc(request, `${TABLE}\n${ROW}`)
      await logIn(page, accountA.email)
      await open(page, workspaceId, id)
      await editor(page).click()
      await editor(page).evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(el.value.length, el.value.length) })
      await editor(page).pressSequentially(' ')
      await expect(offer(page)).toHaveCount(0)
      // The tool adds a second row in this edit: that one (and only that one) is offered, and Keep drops the offer.
      await editor(page).evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(el.value.length - 3, el.value.length - 3) })
      await editor(page).press('Tab')
      await expect(offer(page)).toBeVisible()
      await offer(page).getByRole('button', { name: 'Keep' }).click()
      await expect(offer(page)).toHaveCount(0)
    })
  })
}
