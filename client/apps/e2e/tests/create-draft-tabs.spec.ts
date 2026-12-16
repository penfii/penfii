import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PR-M6: the create-ticket draft is one per tab. Two tabs with the form open keep two drafts and neither replaces the
 * other's text; a new tab opens empty and is offered a closed tab's draft, taking it only when asked.
 */
test('two tabs with the create form keep two drafts, and a closed tab\'s draft is offered to a new one', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-create-draft ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  const url = `/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`
  const panel = (tab: Page) => tab.locator('aside.create-panel')
  const title = (tab: Page) => panel(tab).getByRole('textbox', { name: /^Title/ })
  const stored = (tab: Page) => tab.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('penfii.ticketDraft')).map(([, value]) => (JSON.parse(value) as { title: string }).title).sort())

  const one = page
  const two = await page.context().newPage()
  await one.goto(url)
  await two.goto(url)
  await expect(title(one)).toBeVisible()
  await expect(title(two)).toBeVisible()
  // Tab 1 is open and holds its draft: tab 2 starts empty and is not offered it.
  await title(one).fill('AAA')
  await expect.poll(() => stored(one)).toEqual(['AAA'])
  await two.reload()
  await expect(title(two)).toHaveValue('')
  await expect(panel(two).getByText(/A draft from another window is kept/)).toHaveCount(0)

  // Both tabs write: two drafts, neither replaces the other.
  await title(two).fill('BBB')
  await expect.poll(() => stored(one)).toEqual(['AAA', 'BBB'])
  await one.reload()
  await expect(title(one)).toHaveValue('AAA')
  await two.reload()
  await expect(title(two)).toHaveValue('BBB')

  // Tab 1 closes: its lock is released, and a new tab is offered its draft (never given it).
  const closedTab = await one.evaluate(() => sessionStorage.getItem('penfii.tab.id') ?? '')
  await one.close()
  await expect.poll(() => two.evaluate(async (id) => !(await navigator.locks.query()).held?.some((lock) => lock.name === `penfii.tab:${id}`), closedTab)).toBe(true)
  const three = await two.context().newPage()
  await three.goto(url)
  await expect(title(three)).toHaveValue('')
  await expect(panel(three).getByText(/A draft from another window is kept/)).toContainText('AAA')
  await panel(three).getByRole('button', { name: 'Continue that draft' }).click()
  await expect(title(three)).toHaveValue('AAA')
  await expect.poll(() => stored(three)).toEqual(['AAA', 'BBB'])
  // Tab 2 still has its own text.
  await two.reload()
  await expect(title(two)).toHaveValue('BBB')
})
