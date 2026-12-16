import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-082: the profile button says it opens a menu (aria-haspopup="menu"), so its popup is one: role=menu with menuitems,
// focus on the first item when it opens, ArrowDown/ArrowUp (wrapping), Home and End between items, Esc closes it and gives
// focus back to the button, Tab leaves it closed. Before, the popup was a plain group of buttons.
const focusedItem = (page: Page) => page.evaluate(() => {
  const element = document.activeElement
  return element?.getAttribute('role') === 'menuitem' ? element.textContent?.trim() ?? '' : `not a menu item: ${element?.className ?? 'nothing'}`
})

test('the profile menu is a menu: items, arrow keys, Home and End, Esc back to the button', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 })
  await logIn(page, accountA.email)
  const button = page.locator('.user-button')
  await expect(button).toHaveAttribute('aria-haspopup', 'menu')
  await button.focus()
  await page.keyboard.press('Enter')
  await expect(button).toHaveAttribute('aria-expanded', 'true')

  const menu = page.getByRole('menu', { name: accountA.name })
  await expect(menu).toBeVisible()
  const items = await menu.getByRole('menuitem').allTextContents()
  expect(items.map((item) => item.trim())).toEqual(expect.arrayContaining(['Set a status', 'My profile', 'Settings', 'Sign out']))
  const first = items[0].trim()
  const last = items.at(-1)!.trim()
  await expect.poll(() => focusedItem(page)).toBe(first)

  await page.keyboard.press('ArrowDown')
  expect(await focusedItem(page)).toBe(items[1].trim())
  await page.keyboard.press('End')
  expect(await focusedItem(page)).toBe(last)
  await page.keyboard.press('ArrowDown')
  expect(await focusedItem(page)).toBe(first)
  await page.keyboard.press('ArrowUp')
  expect(await focusedItem(page)).toBe(last)
  await page.keyboard.press('Home')
  expect(await focusedItem(page)).toBe(first)

  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(button).toBeFocused()
  await expect(button).toHaveAttribute('aria-expanded', 'false')

  // ArrowUp on the button opens the menu on its last item; Tab then leaves it closed.
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => focusedItem(page)).toBe(last)
  await page.keyboard.press('Tab')
  await expect(menu).toHaveCount(0)
})
