import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-2-O-4: the list stands at the first unread message, so its end is far below. Whoever presses Send there and fails
// sees the failed row and the reason.
test('a send that fails while the list stands at the unread line shows its row and reason', async ({ page, request, allowProblem }) => {
  allowProblem(/503/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await api.createChannel(workspaceId, `e2e-seen-${tag}`, 'PRIVATE')
  const other = await api.newPerson(workspaceId, `seen-${tag}`)
  // One request context holds one sign-in: the other person's id first, then the owner adds them, then they write.
  const otherId = (await (await apiAs(request, other.email)).me()).id
  await (await apiAs(request, accountA.email)).addChannelMember(channel.id, otherId)
  const theirs = await apiAs(request, other.email)
  for (let i = 0; i < 30; i++) await theirs.sendMessage(channel.conversationId, `unread ${i} ${tag}`)
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"db_unavailable","message":"database unavailable"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await expect(page.locator('.unread-line')).toBeInViewport()
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill(`will fail ${tag}`)
  await box.press('ControlOrMeta+Enter')
  const failed = page.locator('.message.outgoing-failed')
  await expect(failed.getByRole('button')).toBeInViewport({ ratio: 1 })
  await expect(failed.getByRole('alert')).toBeInViewport({ ratio: 1 })
})
