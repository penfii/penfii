import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'

// PFI-028: the Workflow panel is taller than a window of 1366x768 (and of 1920x900) and scrolls inside itself. Its own scroll
// used to be put back at the top by the panel's own scroll event, so the add-a-state area at the bottom could not be reached.

const SIZES = [
  { width: 1920, height: 900 },
  { width: 1366, height: 768 },
  { width: 1280, height: 600 },
  { width: 844, height: 390 },
] as const

test.describe('PFI-028: the Workflow panel on a window shorter than it', () => {
  for (const size of SIZES) test(`its bottom is reached by wheel, keyboard and a new state can be added, with the board behind left alone at ${size.width}x${size.height}`, async ({ page }) => {
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `qa-pfi028-${randomUUID().slice(0, 6)}`)
    await api.createTicket(project.id, 'qa-pfi028 ticket')
    // Many states: the default five and seven more.
    const board = await api.board(project.id) as unknown as { workflowVersion: number; states: unknown[] }
    let version = board.workflowVersion
    for (let n = 1; n <= 7; n += 1) {
      const created = await page.request.post(`/v1/projects/${project.id}/workflow/states`, {
        headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
        data: { expectedWorkflowVersion: version, name: `qa-state-${n}`, category: 'IN_PROGRESS', position: 100 + n },
      })
      expect(created.ok()).toBe(true)
      version = ((await created.json()) as { version: number }).version
    }
    await page.setViewportSize(size)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    await page.locator('.view-bar-fixed').getByRole('button', { name: 'Workflow' }).click()
    const panel = page.getByRole('dialog', { name: 'Workflow' })
    await expect(panel).toBeVisible()
    const metrics = () => panel.evaluate((element) => ({ top: element.scrollTop, max: element.scrollHeight - element.clientHeight, bottom: element.getBoundingClientRect().bottom, inner: innerHeight }))
    expect((await metrics()).max, `the panel is taller than the window at ${size.width}x${size.height}`).toBeGreaterThan(0)
    const boardScroll = () => page.evaluate(() => [...document.querySelectorAll('.board, .product-main')].map((element) => element.scrollTop))
    const boardBefore = await boardScroll()

    // The wheel over the panel moves it down to its end and stays there.
    const box = (await panel.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 5000)
    await expect.poll(async () => { const m = await metrics(); return m.max - m.top }, { message: 'scrolled to the end by the wheel' }).toBeLessThanOrEqual(1)
    expect((await metrics()).bottom, 'the panel stays inside the window').toBeLessThanOrEqual(size.height)
    expect(await boardScroll(), 'the board behind did not move').toEqual(boardBefore)

    // The add-a-state area is there, on screen, and works.
    const name = panel.getByRole('textbox', { name: 'State name' })
    await expect(name).toBeInViewport()
    const label = `qa-added-${size.width}`
    await name.fill(label)
    const add = panel.getByRole('button', { name: 'Add', exact: true })
    await expect(add).toBeInViewport()
    await add.click()
    await expect(panel.locator(`input[value="${label}"]`)).toHaveCount(1)

    // From the keyboard: Tab from the top reaches the state name and the browser scrolls it into view; Escape closes.
    await panel.evaluate((element) => { element.scrollTop = 0 })
    await panel.getByRole('heading', { name: 'Workflow' }).focus()
    let tabs = 0
    for (; tabs < 80 && !(await name.evaluate((element) => element === document.activeElement)); tabs += 1) await page.keyboard.press('Tab')
    expect(tabs, 'the state name is reached by Tab before the limit of 80 presses').toBeLessThan(80)
    await expect(name).toBeFocused()
    await expect(name).toBeInViewport()
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
  })
})
