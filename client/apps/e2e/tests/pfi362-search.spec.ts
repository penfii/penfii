import { join } from 'node:path'
import type { Page, TestInfo } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-362 on real screens, 1440 and 390: the second line of a result, Back to the opened row after "Load more", the phone's
// filters in one button, and a person in the quick jump.

// Kept with the run also when it passes, to be looked at.
const shot = (page: Page, testInfo: TestInfo, name: string) => page.screenshot({ path: join(process.env.E2E_ARTIFACTS_DIR ?? testInfo.outputDir, `${name}.png`) })

for (const [name, viewport] of [['wide', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`${name}: results say where and when, and Back returns to the opened row`, async ({ page, request }, testInfo) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const word = `qa362${name}${Date.now()}`
    for (let index = 0; index < 24; index += 1) await api.createDoc(workspaceId, `${word} minutes ${index}`)
    await page.setViewportSize(viewport)
    await logIn(page, accountA.email)
    // The index follows the writes.
    await expect.poll(async () => {
      const answer = await page.request.get(`/v1/workspaces/${workspaceId}/search?q=${word}&kind=all&limit=50`)
      return ((await answer.json()) as { results: unknown[] }).results.length
    }, { timeout: 30_000 }).toBe(24)

    await page.goto(`/w/${workspaceId}/search?q=${word}`)
    const rows = page.locator('[data-result]')
    await expect(rows).toHaveCount(20)
    await expect(rows.first().locator('.search-meta')).toContainText(/Workspace document · .+ · Updated/)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    await shot(page, testInfo, `${name}-results`)
    if (name === 'phone') {
      expect((await rows.first().boundingBox())!.y).toBeLessThan(300)
      await page.getByRole('button', { name: 'Filters' }).click()
      await expect(page.getByRole('combobox', { name: /^Status/ })).toBeVisible()
      await shot(page, testInfo, 'phone-filters')
      await page.keyboard.press('Escape')
      await expect(page.getByRole('combobox', { name: /^Status/ })).toBeHidden()
    }
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(rows).toHaveCount(24)
    const opened = rows.nth(22).getByRole('link')
    await opened.scrollIntoViewIfNeeded()
    const before = await page.locator('.search-page').evaluate((element) => element.scrollTop)
    expect(before).toBeGreaterThan(0)
    await opened.click()
    await expect(page).toHaveURL(/\/docs\?doc=/)
    await page.goBack()
    await expect(rows).toHaveCount(24)
    await expect(rows.nth(22).getByRole('link')).toBeFocused()
    expect(Math.abs(await page.locator('.search-page').evaluate((element) => element.scrollTop) - before)).toBeLessThanOrEqual(2)
  })
}

test('the quick jump shows a person and Enter opens the conversation', async ({ page, request }, testInfo) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/inbox`)
  // The button is there once the app has loaded; a key pressed before that reaches nothing.
  await page.getByRole('button', { name: /Open quick jump/ }).click()
  await page.getByRole('combobox').fill(accountB.name)
  const person = page.getByRole('option', { name: /Person · Send a message/ })
  await expect(person).toBeVisible()
  await shot(page, testInfo, 'quick-jump')
  await person.hover()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}/)
})
