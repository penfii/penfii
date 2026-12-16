import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * X2-06: in a page's "More actions" menu, "Full width" began further right than the other items (a check-mark box before
 * its text). Every item's text now starts at the same place; the mark sits at the end of its row.
 */
test("the page menu's items, Full width included, begin at the same place", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await api.createDoc(workspaceId, `e2e-doc-menu ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  await page.locator('.doc-topbar').getByRole('button', { name: 'More actions' }).click()
  const menu = page.locator('.pop-panel .menu-list')
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Full width' })).toBeVisible()
  const starts = await menu.evaluate((list) => [...list.querySelectorAll<HTMLElement>('button')].map((item) => {
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) })
    const text = walker.nextNode()
    const range = document.createRange()
    if (text) range.selectNodeContents(text)
    return { label: item.textContent?.trim() ?? '', left: Math.round(range.getBoundingClientRect().left) }
  }))
  expect(starts.length).toBeGreaterThan(2)
  const lefts = new Set(starts.map((start) => start.left))
  expect(lefts.size, JSON.stringify(starts)).toBe(1)
})
