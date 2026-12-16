import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'

/**
 * X2-01: on a page six levels deep, at 1280 px, the crumb (Docs › top › … › parent › page) was drawn under the actions on
 * its right: its steps could not shrink and the page's name had no ellipsis. The crumb now stays in its own room; the
 * pages above give way first (cut to their first letters, named in full by their title), and the page's own name is cut
 * only after them.
 */
test('the crumb of a deep page stays clear of the actions at 1280 px, and the pages above give way before the page name', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  let parentId: string | null = null
  let id = ''
  for (let level = 1; level <= 6; level++) {
    const title = level < 6 ? `e2e-crumb ${tag} level ${level} with a rather long page name` : `Release plan ${tag}`
    const created: { id: string } = await api.request.fetch(`/v1/workspaces/${workspaceId}/docs`, {
      method: 'POST', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { title, visibility: 'WORKSPACE', parentId },
    }).then(async (response) => { expect(response.ok(), await response.text()).toBe(true); return response.json() as Promise<{ id: string }> })
    parentId = created.id
    id = created.id
  }
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${id}`)
  const crumb = page.locator('.doc-topbar nav.doc-crumb')
  const name = crumb.locator('b[aria-current="page"]')
  await expect(name).toHaveText(`Release plan ${tag}`)
  // The top page and the parent are named (the pages between are behind "…").
  await expect(crumb.getByRole('link', { name: new RegExp(`${tag} level 5`) })).toBeVisible()

  const boxes = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
    const b = document.querySelector<HTMLElement>('.doc-topbar .doc-crumb b')!
    const nav = document.querySelector<HTMLElement>('.doc-topbar .doc-crumb')!
    const actions = box('.doc-topbar .doc-actions')
    // What the crumb draws: the right edge of its parts, clipped to its own box only if it clips.
    const clips = getComputedStyle(nav).overflowX !== 'visible'
    const drawn = Math.max(...[...nav.querySelectorAll('a, b, button')].map((element) => clips ? Math.min(element.getBoundingClientRect().right, nav.getBoundingClientRect().right) : element.getBoundingClientRect().right))
    return { drawnRight: drawn, navRight: nav.getBoundingClientRect().right, actionsLeft: actions.left, nameFits: b.scrollWidth <= b.clientWidth + 1, nameWidth: b.clientWidth, linkWidths: [...nav.querySelectorAll('.doc-crumb-step a')].map((link) => link.getBoundingClientRect().width) }
  })
  expect(boxes.navRight, 'the crumb ends before the actions begin').toBeLessThanOrEqual(boxes.actionsLeft + 0.5)
  expect(boxes.drawnRight, 'nothing of the crumb is drawn under the actions').toBeLessThanOrEqual(boxes.actionsLeft + 0.5)
  // The page's own name comes first: it is cut only once every page above is down to its first letters (2rem).
  const aboveAtLeast = Math.min(...boxes.linkWidths)
  const aboveAtMost = Math.max(...boxes.linkWidths)
  expect(boxes.nameFits || aboveAtMost <= 32.5, `the name is cut (${boxes.nameWidth}px) only when the pages above are at their least (${boxes.linkWidths.join(', ')})`).toBe(true)
  // The pages above are cut, not hidden.
  expect(aboveAtLeast, 'each page above keeps its first letters').toBeGreaterThanOrEqual(31.5)
  expect(boxes.nameWidth, 'the page name keeps at least 6rem').toBeGreaterThanOrEqual(95.5)

  // The crumb clips what does not fit, but not the menu of the pages between.
  await crumb.locator('.doc-crumb-more').click()
  const between = page.locator('.doc-crumb-list a')
  await expect(between).toHaveCount(3)
  await expectReachable(between)
})
