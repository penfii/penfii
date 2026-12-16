import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-091 #3: a Project's Table takes the whole window (rail and nav hidden, `?full=1` in the address, Escape and Back leave
// it, focus returns to the toggle), and its columns are shown in the order the person chose, kept on reload.
test('the Table goes full screen and back, and keeps the column order the person chose', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi091-${randomUUID().slice(0, 6)}`)
  await api.createTicket(project.id, 'e2e-pfi091 first ticket')
  await api.createTicket(project.id, 'e2e-pfi091 second ticket')

  await page.setViewportSize({ width: 1366, height: 768 })
  await logIn(page, accountA.email)
  const work = `/w/${workspaceId}/projects/${project.id}/work`
  await page.goto(`${work}?layout=table`)
  await expect(page.getByRole('table')).toBeVisible()
  const rail = page.locator('nav.rail')
  await expect(rail).toBeVisible()
  const main = page.locator('.product-main')
  const framed = await main.boundingBox()
  expect(framed?.x ?? 0).toBeGreaterThan(100)

  // Enter: the rail and the nav give their room to the work region, and the address says so.
  const toggle = page.getByRole('button', { name: 'Full screen' })
  await toggle.click()
  await expect(page).toHaveURL(/[?&]full=1/)
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect(rail).toBeHidden()
  await expect(page.locator('.workspace-nav')).toBeHidden()
  await expect.poll(async () => Math.round((await main.boundingBox())?.x ?? -1)).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)

  // A reload keeps it; Escape leaves it and the keyboard is back on the toggle.
  await page.reload()
  await expect(page.getByRole('table')).toBeVisible()
  await expect(rail).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page).not.toHaveURL(/[?&]full=1/)
  await expect(rail).toBeVisible()
  await expect(toggle).toBeFocused()

  // Back leaves it too.
  await toggle.click()
  await expect(rail).toBeHidden()
  await page.goBack()
  await expect(page).not.toHaveURL(/[?&]full=1/)
  await expect(rail).toBeVisible()

  // Column order: Priority moved two places earlier, for this person, and still there after a reload.
  const headers = () => page.getByRole('table').getByRole('columnheader').allTextContents()
  const named = async () => (await headers()).map((text) => text.replace(/[↑↓]/g, '').trim()).filter(Boolean).slice(0, 5)
  expect(await named()).toEqual(['Key', 'Title', 'State', 'Assignee', 'Priority'])
  await page.getByRole('button', { name: 'Display' }).click()
  await expect(page.getByRole('checkbox', { name: 'Title' })).toBeDisabled()
  await page.getByRole('button', { name: 'Move Priority earlier' }).click()
  await expect(page.getByRole('button', { name: 'Move Priority earlier' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(named).toEqual(['Key', 'Title', 'Priority', 'State', 'Assignee'])
  await page.reload()
  await expect(page.getByRole('table')).toBeVisible()
  expect(await named()).toEqual(['Key', 'Title', 'Priority', 'State', 'Assignee'])
})
