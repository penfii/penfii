import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// X2-17 / X2-18: the settings window grows with a large screen (to a cap), and on a phone no control is smaller than 24 px
// and the Ticket fields list shows no bullets.

test('on a 4K screen the settings window is larger than on a laptop, and stays below its cap', async ({ page, request }) => {
  const workspace = await (await apiAs(request, accountA.email)).workspaceId()
  await logIn(page, accountA.email)
  const width = async (size: { width: number; height: number }) => {
    await page.setViewportSize(size)
    await page.goto(`/w/${workspace}/settings/admin/members`)
    const modal = page.locator('.settings-modal')
    await expect(modal).toBeVisible()
    const dialog = await page.locator('dialog.dialog[open]').boundingBox()
    const body = await modal.boundingBox()
    return { dialogWidth: dialog!.width, height: body!.height }
  }
  const laptop = await width({ width: 1280, height: 720 })
  const large = await width({ width: 3840, height: 2160 })
  expect(large.dialogWidth).toBeGreaterThan(laptop.dialogWidth + 150)
  expect(large.dialogWidth).toBeLessThanOrEqual(80 * 16 + 1)
  expect(large.height).toBeGreaterThan(laptop.height + 200)
  expect(large.height).toBeLessThanOrEqual(62 * 16 + 1)
})

test('on a phone the Ticket fields list has no bullets and no checkbox is smaller than 24 px', async ({ page, request }) => {
  const workspace = await (await apiAs(request, accountA.email)).workspaceId()
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/w/${workspace}/settings/admin/ticketFields`)
  const list = page.locator('.ticket-fields-list').first()
  await expect(list).toBeVisible()
  expect(await list.evaluate((element) => getComputedStyle(element).listStyleType)).toBe('none')
  const sizes = await page.getByRole('checkbox').evaluateAll((boxes) => boxes.map((box) => { const rect = box.getBoundingClientRect(); return Math.min(rect.width, rect.height) }))
  expect(sizes.length).toBeGreaterThan(5)
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(24)
})
