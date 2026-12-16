import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// S3: on a phone the focused Doc editor must stay above the on-screen keyboard. iOS keeps the window's height and shrinks the
// visual viewport, so the test stands in a visual viewport of that kind and types at the end of a long text.
test('on a phone the caret of the Doc editor stays above the on-screen keyboard', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const doc = await api.createDoc(workspace, `e2e keyboard ${randomUUID().slice(0, 6)}`)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    const target = new EventTarget()
    const fake = Object.assign(target, { offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1, width: 390, height: 844 })
    Object.defineProperty(window, 'visualViewport', { value: fake, configurable: true })
    ;(window as unknown as { __keyboard: (height: number) => void }).__keyboard = (height) => { fake.height = height; target.dispatchEvent(new Event('resize')) }
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/docs?doc=${doc.id}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const box = page.locator('[data-doc-editor] textarea.md-textarea')
  await box.fill(Array.from({ length: 60 }, (_, i) => `line ${String(i)} of a long page`).join('\n'))
  await box.focus()
  await page.keyboard.press('Control+End')
  await page.evaluate(() => { (window as unknown as { __keyboard: (h: number) => void }).__keyboard(508) })
  await page.keyboard.type(' typed')
  await expect.poll(async () => box.evaluate((el) => el.getBoundingClientRect().bottom), { timeout: 5000 }).toBeLessThanOrEqual(508)
})
