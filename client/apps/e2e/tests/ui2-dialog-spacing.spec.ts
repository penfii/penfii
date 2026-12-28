// UI-2-A-1: a dialog's notes stand one gap apart; a paragraph's own margins do not add to the dialog's.
import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

test('the place of a new page and its notes are not set apart twice', async ({ page, request }) => {
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs`)
  await page.getByRole('button', { name: 'New document' }).first().click()
  await page.getByRole('textbox', { name: 'Title (required)' }).fill(`e2e-spacing-${randomUUID().slice(0, 6)}`)
  await page.getByRole('button', { name: /^(Save|저장)$/ }).click()
  const dialog = page.getByRole('dialog')
  const select = (await dialog.locator('.doc-new-place select').boundingBox())!
  const placeNote = (await dialog.locator('.doc-new-place > p').boundingBox())!
  const shareNote = (await dialog.locator('.dialog-body > p.hint').first().boundingBox())!
  expect(placeNote.y - (select.y + select.height), 'under the choice').toBeLessThanOrEqual(12)
  expect(shareNote.y - (placeNote.y + placeNote.height), 'between the two notes').toBeLessThanOrEqual(24)
})
