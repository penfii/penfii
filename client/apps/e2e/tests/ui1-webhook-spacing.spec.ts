import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

test('each field of the webhook form stands apart from the one above it', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-hook-${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}?settings=1`)
  await page.getByRole('button', { name: 'Manage' }).click()
  const fields = page.getByRole('dialog').last().locator('form > label')
  await expect(fields).toHaveCount(3)
  // From the control above to the label's own words: the labels are inline, so their boxes say nothing about the space.
  const gaps = await fields.evaluateAll((labels) => labels.slice(1).map((label, index) => {
    const words = document.createRange()
    words.selectNodeContents(label.firstChild!)
    return words.getBoundingClientRect().top - labels[index]!.querySelector('input, select')!.getBoundingClientRect().bottom
  }))
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8)
})
