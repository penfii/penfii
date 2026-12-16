import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// FEA-094: the box is emptied, and the page's own request that ends the Draft is made, only after the server has taken the
// message. A reload or a closed tab in that moment loses that request; the sent text must not come back all the same.
// The page's request is refused here so the order is fixed: whatever the page does after the send never reaches the server.

test('a sent message does not come back as a Draft when what the page does after sending is lost', async ({ page, request, allowProblem }) => {
  // The page's own request that ends the Draft is refused below (each engine names that its own way), and Chromium logs it.
  allowProblem(/^request failed: DELETE \S+\/v1\/drafts\?contextKind=CHANNEL_COMPOSE&/)
  allowProblem(/^console\.error: Failed to load resource: net::ERR_FAILED$/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-send-draft-${Date.now()}`)
  const text = `sent and gone ${Date.now()}`
  const box = page.getByRole('textbox', { name: /message/i }).first()

  await logIn(page, accountA.email)
  let refused = 0
  await page.route('**/v1/drafts?**', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue()
    refused += 1
    return route.abort()
  })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await box.click()
  await page.keyboard.type(text)
  // The Draft is on the server before the message goes out.
  await expect.poll(async () => JSON.stringify((await api.draft('CHANNEL_COMPOSE', channel.conversationId))?.payload ?? '')).toContain(text)

  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByRole('article').getByText(text)).toBeVisible()
  await expect(box).toHaveText('')
  // The page did try to end the Draft itself, and that request was lost.
  await expect.poll(() => refused).toBeGreaterThan(0)

  // The send alone ended it: nothing on the server, and nothing in the box after a reload.
  expect(await api.draft('CHANNEL_COMPOSE', channel.conversationId)).toBeNull()
  await page.unroute('**/v1/drafts?**')
  await page.reload()
  await expect(page.getByRole('article').getByText(text)).toBeVisible()
  await expect(box).toHaveText('')
  expect(await api.draft('CHANNEL_COMPOSE', channel.conversationId)).toBeNull()
})
