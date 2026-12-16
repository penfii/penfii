import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * The usability and accessibility pass (axe, keyboard, zoom, forced colours, per engine): what it found and fixed stays fixed.
 */

test.describe('forced colours', () => {
  test.use({ forcedColors: 'active' })

  // `box-shadow` is dropped in forced colours: a focus ring drawn only with one is no ring at all there.
  test('every keyboard focus stop has an outline, not only a box-shadow', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-a11y-${randomUUID().slice(0, 6)}`)
    await api.createTicket(project.id, 'A ticket to tab through')
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?layout=board`)
    test.skip(!(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)), 'this engine cannot emulate forced colours')
    await expect(page.getByRole('heading').first()).toBeVisible()
    const bare: string[] = []
    let stops = 0
    for (let step = 0; step < 14; step += 1) {
      await page.keyboard.press('Tab')
      const stop = await page.evaluate(() => {
        const element = document.activeElement
        if (!element || element === document.body) return null
        const style = getComputedStyle(element)
        return { name: `${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 24)}"`, outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 }
      })
      if (!stop) continue
      stops += 1
      if (!stop.outline) bare.push(stop.name)
    }
    expect(stops, 'the walk reached controls').toBeGreaterThan(5)
    expect(bare, 'focus stops with no outline in forced colours').toEqual([])
  })
})
