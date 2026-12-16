import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { evidencePath } from '../support/evidence'
import { expect, test } from '../support/test'

// PFI-052 follow-up: on a phone the incoming-webhook guide is a full-width sheet (no strip beside it), and its code example is
// unwrapped, focusable by name and scrolls sideways; on desktop the guide keeps its own width.

async function openGuide(page: import('@playwright/test').Page, request: import('@playwright/test').APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const channel = await api.createChannel(workspace, `e2e-guide-sheet-${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?settings=1`)
  await page.getByRole('dialog', { name: 'Channel settings' }).getByRole('button', { name: 'Webhooks' }).click()
  await page.getByRole('dialog', { name: 'Incoming webhooks' }).getByRole('button', { name: 'Integration guide' }).click()
  const guide = page.getByRole('dialog', { name: 'Incoming webhook integration guide' })
  await expect(guide).toBeVisible()
  return guide
}

for (const { width, scheme } of [{ width: 390, scheme: 'light' }, { width: 390, scheme: 'dark' }, { width: 320, scheme: 'light' }] as const) {
  test.describe(`${scheme}`, () => {
  test.use({ colorScheme: scheme })
  test(`the webhook guide is a full-width sheet and its code scrolls sideways at ${width} (${scheme})`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 844 })
    const guide = await openGuide(page, request)
    const box = await guide.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.x, 'no strip on the left').toBeLessThanOrEqual(0.5)
    expect(Math.abs(box!.width - width), 'the sheet uses the whole width').toBeLessThanOrEqual(1)
    const code = guide.getByRole('region', { name: 'Request example' })
    const sizes = await code.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, wrap: getComputedStyle(el).whiteSpace }))
    expect(sizes.scroll, 'the command is cut at the edge, not wrapped').toBeGreaterThan(sizes.client)
    expect(sizes.wrap).toBe('pre')
    await code.focus()
    await expect(code).toBeFocused()
    await page.keyboard.press('ArrowRight') // End scrolls the block (vertical) axis; the arrows scroll a focused unwrapped line sideways
    await expect.poll(() => code.evaluate((el) => el.scrollLeft), { message: 'the keyboard scrolls it (the browser may animate the scroll)' }).toBeGreaterThan(0)
    await code.evaluate((el) => { el.scrollLeft = 0 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    if (width === 390) {
      const body = await page.screenshot()
      await info.attach(`webhook-guide-${scheme}-390.png`, { body, contentType: 'image/png' })
      writeFileSync(evidencePath(info, `webhook-guide-${scheme}-390.png`), body)
    }
  })
  })
}

test('the webhook guide keeps its own width on a desktop window', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const guide = await openGuide(page, request)
  const box = await guide.boundingBox()
  expect(box!.width).toBeGreaterThan(600)
  expect(box!.width).toBeLessThanOrEqual(860 + 1)
})
