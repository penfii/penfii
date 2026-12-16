import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'

/**
 * X2-03: the first Tab stop on a page is a standard skip link. Hidden until focused, then shown on screen; Enter takes the
 * focus to the page's work, past the rail and the side list.
 */
test('the first Tab stop is a skip link, shown while focused, and Enter takes the focus to the page', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs`)
  const skip = page.getByRole('link', { name: 'Skip to main content' })
  await expect(skip).toBeAttached()
  await expect(skip, 'hidden until focused').toHaveCSS('clip-path', 'inset(50%)')
  await page.locator('body').focus()
  await page.keyboard.press('Tab')
  await expect(skip).toBeFocused()
  await expectReachable(skip)
  await page.keyboard.press('Enter')
  expect(await page.evaluate(() => document.querySelector('.product-main')?.contains(document.activeElement) ?? false)).toBe(true)
})
