import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// The reason, Retry and remove of a failed upload are inside its card, not drawn over it or beside it.
for (const [name, width] of [['desktop', 1440], ['phone', 390]] as const) {
  test(`a failed upload is told inside its card on a ${name}`, async ({ page, request, allowProblem }, testInfo) => {
    allowProblem(/503/) // the transfer this test refuses
    await page.setViewportSize({ width, height: 900 })
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `e2e-card-${randomUUID().slice(0, 6)}`)
    await page.route('**/v1/files/*/content', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"storage_unavailable","message":"away"}' }))
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    await page.locator('.composer input[type=file]').first().setInputFiles({ name: 'card.txt', mimeType: 'text/plain', buffer: Buffer.from('card') })
    const card = page.locator('.upload-tray .attachment-card.failed')
    await expect(card.getByRole('alert')).toBeVisible()
    await testInfo.attach('card', { body: await page.locator('.composer').screenshot(), contentType: 'image/png' })
    const outer = (await card.boundingBox())!
    for (const part of [card.getByRole('alert'), card.getByRole('button', { name: /retry/i }), card.getByRole('button', { name: /remove/i }), card.getByText('card.txt', { exact: true })]) {
      const box = (await part.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(outer.x)
      expect(box.y).toBeGreaterThanOrEqual(outer.y)
      expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width)
      expect(box.y + box.height).toBeLessThanOrEqual(outer.y + outer.height)
    }
    const reason = card.getByRole('alert')
    expect(await reason.evaluate((node) => node.scrollWidth <= node.clientWidth), 'the reason is not cut').toBe(true)
  })
}
