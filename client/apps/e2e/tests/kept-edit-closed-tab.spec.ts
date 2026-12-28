import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/*
 * PFI-255: what was being edited in a tab that is now closed is offered again, saved only when the person saves it, and
 * never offered to another account of the same browser.
 */
test('a message edit left by a closed page is continued and saved in a new one, by its writer only', async ({ page, request, watchPage }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const channel = await owner.createChannel(workspaceId, `e2e-kept-${randomUUID().slice(0, 6)}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd: 'the sent text' },
  })
  expect(sent.ok(), await sent.text()).toBe(true)
  const other = await owner.newPerson(workspaceId, 'other', 'ADMIN')
  const chat = `/w/${workspaceId}/c/${channel.conversationId}`

  await logIn(page, accountA.email)
  await page.goto(chat)
  const article = page.getByRole('article').filter({ hasText: 'the sent text' })
  await article.hover()
  await article.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  // While it is edited the row no longer shows the sent text: the box is found by its own place.
  await page.locator('.edit-box textarea').fill('half rewritten')
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((key) => key.includes('keptEdit')))).toBe(true)
  const context = page.context()
  await page.close()

  const next = await context.newPage()
  watchPage(next)
  const writes: string[] = []
  next.on('request', (sentNow) => { if (sentNow.method() === 'PATCH') writes.push(sentNow.url()) })
  await next.goto(chat)
  const again = next.getByRole('article').filter({ hasText: 'the sent text' })
  await again.getByRole('button', { name: 'Continue editing' }).click()
  const box = next.locator('.edit-box textarea')
  await expect(box).toHaveValue('half rewritten')
  expect(writes, 'nothing is sent before the person saves').toEqual([])
  await box.press('Control+Enter')
  await expect(next.getByRole('article').filter({ hasText: 'half rewritten' })).toBeVisible()
  expect(writes).toHaveLength(1)

  // A second edit is left the same way; the person signs out and another signs in on this browser.
  const mine = next.getByRole('article').filter({ hasText: 'half rewritten' })
  await mine.hover()
  await mine.getByRole('button', { name: 'Message actions' }).click()
  await next.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  await next.locator('.edit-box textarea').fill('a private thought')
  await expect.poll(() => next.evaluate(() => Object.keys(localStorage).some((key) => key.includes('keptEdit')))).toBe(true)
  await next.close()
  const last = await context.newPage()
  watchPage(last)
  // The session ends without the sign-out that clears the browser, so what was written is still stored.
  await context.clearCookies()
  await logIn(last, other.email)
  await last.goto(chat)
  await expect(last.getByRole('article').filter({ hasText: 'half rewritten' })).toBeVisible()
  await expect(last.getByRole('button', { name: 'Continue editing' })).toHaveCount(0)
  await expect(last.getByText('a private thought')).toHaveCount(0)
})
