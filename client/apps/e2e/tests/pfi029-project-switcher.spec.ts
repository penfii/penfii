import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'

// PFI-029: the Project switcher's way to every Project sat at the end of its list, so in a workspace with many Projects reaching it
// meant a long scroll.

test.describe('PFI-029: the Project switcher', () => {
  test('the Project switcher keeps its search and "See all Projects" in view while a long list scrolls between them', async ({ page }) => {
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const stamp = randomUUID().slice(0, 5)
    const first = await api.createProject(workspaceId, `qa-pfi029-sw-${stamp}-0`)
    for (let n = 1; n <= 24; n += 1) await api.createProject(workspaceId, `qa-pfi029-sw-${stamp}-${n}`)
    await page.setViewportSize({ width: 1366, height: 600 })
    await page.goto(`/w/${workspaceId}/projects/${first.id}`)
    await page.locator('.project-switch-trigger').click()
    const panel = page.getByRole('dialog', { name: /qa-pfi029-sw-/ })
    await expect(panel).toBeVisible()
    const all = panel.getByRole('link', { name: 'See all Projects' })
    const search = panel.getByRole('searchbox')
    await expect(all).toBeInViewport()
    const box = (await panel.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 700)
    await expect.poll(() => panel.locator('.project-switch').evaluate((element) => element.scrollTop)).toBeGreaterThan(300)
    await expect(all).toBeInViewport()
    await expect(search).toBeInViewport()
    await all.click()
    await expect(page).toHaveURL(/\/projects\?browse=all/)
  })
})
