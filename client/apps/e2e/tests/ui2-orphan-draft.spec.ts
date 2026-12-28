// UI-2-A-10: a sub-page draft whose parent page was trashed can be saved elsewhere, for nobody else unless chosen.
import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

test('the refusal of a sub-page draft offers to save it without the trashed parent', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const headers = { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }
  const parent = await api.createDoc(workspaceId, `e2e-gone-${tag}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?draft=1&parent=${parent.id}`)
  await page.getByRole('textbox', { name: 'Title (required)' }).fill(`e2e-orphan-${tag}`)
  expect((await request.delete(`/v1/docs/${parent.id}?expectedRevisionNo=${parent.revisionNo}`, { headers })).ok()).toBe(true)
  allowProblem(/422|400|\/docs/)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Save and create' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Save without the page above' }).click()
  await expect(dialog.getByRole('radio', { name: /Only people invited/ })).toBeChecked()
  await expect(dialog.getByRole('combobox', { name: 'Place' })).toBeVisible()
  await page.screenshot({ path: '/tmp/orphan-1440.png' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: '/tmp/orphan-390.png' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await dialog.getByRole('button', { name: 'Save and create' }).click()
  await expect(page.getByRole('textbox', { name: 'Document title' })).toHaveValue(`e2e-orphan-${tag}`)
})
