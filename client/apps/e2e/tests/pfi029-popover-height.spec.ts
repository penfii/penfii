import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'

// PFI-029: the Board toolbar's panels (Filter, Display) hung below their button with a height limit taken from the window, not from
// the room left under the button, so on a window shorter than about 870px their bottom was below the screen although they
// showed a scrollbar. They now take the room that is left and scroll inside it.

test.describe('PFI-029: toolbar panels on a short window', () => {
  for (const size of [{ width: 1366, height: 768 }, { width: 1366, height: 600 }, { width: 1920, height: 900 }]) {
    test(`the Filter and Display panels stay inside a ${size.width}x${size.height} window and their last control can be reached`, async ({ page }) => {
      await logIn(page, accountA.email)
      const api = new Api(page.request)
      const workspaceId = await api.workspaceId()
      const project = await api.createProject(workspaceId, `qa-pfi029-${randomUUID().slice(0, 6)}`)
      await api.createTicket(project.id, 'qa-pfi029 ticket')
      await page.setViewportSize(size)
      await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
      for (const name of ['Filter', 'Display']) {
        await page.getByRole('button', { name, exact: true }).click()
        const panel = page.getByRole('dialog', { name })
        await expect(panel).toBeVisible()
        const inside = () => panel.evaluate((element) => { const b = element.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth })
        expect(await inside(), `${name} is inside the window before scrolling`).toBe(true)
        const box = (await panel.boundingBox())!
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.wheel(0, 5000)
        await expect.poll(() => panel.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop), { message: `${name} scrolls to its end` }).toBeLessThanOrEqual(1)
        const last = panel.locator('button, input, select, [role="radio"], [role="checkbox"]').last()
        await expect(last).toBeInViewport()
        expect(await inside(), `${name} is still inside the window`).toBe(true)
        await page.keyboard.press('Escape')
        await expect(panel).toHaveCount(0)
      }
    })
  }
})
