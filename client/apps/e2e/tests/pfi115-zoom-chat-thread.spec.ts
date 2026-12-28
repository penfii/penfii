import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/*
 * PFI-280 at real browser zoom (the PFI-115 zoom projects): the thread fits the window, can be closed, and closing it gives
 * the focus back to the control that opened it.
 */
test('a thread fits a zoomed window and closing it returns the focus', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-zoom-thread-${randomUUID().slice(0, 6)}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd: `${'w'.repeat(200)} a message with a reply` } })
  expect(sent.ok(), await sent.text()).toBe(true)
  // One reply, so that the message carries the control that opens its thread at every width (the menu is another on a phone).
  const replied = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd: 'the reply', threadRootId: ((await sent.json()) as { id: string }).id } })
  expect(replied.ok(), await replied.text()).toBe(true)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)

  const message = page.getByRole('article').filter({ hasText: 'a message with a reply' })
  const reply = message.locator('a.reply-count')
  await reply.focus()
  await page.keyboard.press('Enter')
  const panel = page.locator('.thread-column')
  await expect(panel.locator('.composer')).toBeVisible()
  await expect(panel.locator('.thread-close')).toBeInViewport()
  await expect(panel.locator('.composer')).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
  await info.attach('thread-zoomed', { body: await page.screenshot(), contentType: 'image/png' })

  await panel.locator('.thread-close').focus()
  await page.keyboard.press('Enter')
  await expect(panel).toHaveCount(0)
  await expect(reply).toBeFocused()
})
