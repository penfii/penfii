import { randomInt, randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-153: the Docs tree draws a Project's heading above its pages and a page above its sub-pages, whatever the length of the
// names, at the normal and at twice the text size. The sidebar's list items are flex rows, which once put each list beside
// its heading in a column a few letters wide.

async function makeTree(request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const projectName = `e2e-pfi153 a long Project name of several words ${tag} 아주긴프로젝트이름${'x'.repeat(40)}`
  // The key is the widest there is but for three letters that make it this run's own (the check below shows the widest itself): a
  // random key was narrow enough to pass or too wide, by chance.
  const own = Array.from({ length: 3 }, () => String.fromCharCode(65 + randomInt(26))).join('')
  const created = await request.post(`/v1/workspaces/${workspaceId}/projects`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { name: projectName, teamIds: [], ticketPrefix: `${WIDEST_KEY.slice(0, 7)}${own}` },
  })
  expect(created.ok(), `${created.status()}: ${await created.text()}`).toBe(true)
  const project = (await created.json()) as { id: string }
  const titles = [`Top ${tag} with a title longer than the sidebar is wide`, `Child ${tag}`, `Grandchild ${tag}`]
  let parentId: string | undefined
  for (const title of titles) {
    const response = await request.post(`/v1/workspaces/${workspaceId}/docs`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { title, visibility: 'PROJECT', projectId: project.id, scopeProjectId: project.id, parentId },
    })
    expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true)
    parentId = ((await response.json()) as { id: string }).id
  }
  return { workspaceId, projectName, titles }
}

// Hover and focus show a row's actions. They must not move a row: on a phone the row that lost them grew by a line between the
// press and the release of a tap on the row below, which then came up beside the button it had gone down on.
async function checkRowsStayPut(page: Page, titles: string[]) {
  const tree = page.getByRole('navigation', { name: 'Document list' })
  const rest = async () => {
    await page.mouse.move(0, 0)
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur() })
  }
  // Every row's place and height, from the first row: scrolling a row into view changes none of them.
  const places = () => tree.evaluate((nav) => {
    const rows = [...nav.querySelectorAll('.doc-tree-row')].map((row) => row.getBoundingClientRect())
    return rows.flatMap((box) => [box.top - rows[0]!.top, box.height])
  })
  await rest()
  const atRest = await places()
  for (const title of titles) {
    // By the whole title: "Child …" is also part of "Grandchild …".
    const link = tree.locator(`a.doc-tree-open[title="${title}"]`)
    const row = tree.locator('.doc-tree-row').filter({ has: page.locator(`a.doc-tree-open[title="${title}"]`) })
    for (const state of ['hover', 'focus'] as const) {
      await rest()
      // The row, not the title: where the pointer can hover, the actions come to lie over the title.
      await (state === 'hover' ? row.hover() : link.focus())
      const now = await places()
      expect(now).toHaveLength(atRest.length)
      // Up to a pixel is how a scrolled list rounds; a row that wraps once more moves by a line.
      expect(now.filter((value, index) => Math.abs(value - atRest[index]!) > 1), `no row moves with ${state} on ${title}`).toEqual([])
      if (page.viewportSize()!.width >= 600) continue
      const sizes = await row.locator('.doc-tree-actions button').evaluateAll((buttons) => buttons.map((button) => { const box = button.getBoundingClientRect(); return Math.min(box.width, box.height) }))
      expect(sizes.length, `the actions of ${title}`).toBeGreaterThan(0)
      expect(Math.min(...sizes), `the actions of ${title} keep their size`).toBeGreaterThanOrEqual(36)
    }
  }
  await rest()
}

// A key has at most 10 characters and W is the widest: at twice the text size such a key may break once.
const WIDEST_KEY = 'W'.repeat(10)

async function checkLayout(page: Page, projectName: string, titles: string[], mostKeyLines: number) {
  const tree = page.getByRole('navigation', { name: 'Document list' })
  const group = tree.locator('button.doc-group', { hasText: projectName })
  // On a phone the list opens from the bar above the page, and starts open or closed by what is chosen. Which it is is told once
  // the list is shown or the bar says it is closed: the list appears only when the Projects' names have come, and asking before
  // that took a list that was not there yet for a closed one (and would then have closed an open one).
  const closedBar = page.getByRole('button', { name: 'Documents: Docs home', expanded: false })
  await expect(tree.or(closedBar)).toBeVisible()
  if (!(await tree.isVisible())) await closedBar.click()
  await expect(group).toHaveAttribute('aria-expanded', 'true')
  for (const title of titles.slice(0, -1)) {
    // A page's row comes only after its parent was opened: asked before that, a closed page looks like one without a toggle.
    const closed = tree.getByRole('button', { name: `Expand: ${title}` })
    const open = tree.getByRole('button', { name: `Collapse: ${title}` })
    await expect(closed.or(open)).toBeVisible()
    if (await closed.isVisible()) await closed.click()
    await expect(open).toBeVisible()
  }
  await expect(tree.locator('.doc-tree-row', { hasText: titles[2] })).toBeVisible()
  await group.evaluate((heading, key) => { heading.querySelector('.doc-group-key')!.textContent = key }, WIDEST_KEY)
  const box = await group.evaluate((heading, names) => {
    const nav = heading.closest('nav')!
    const rect = (element: Element) => {
      const { left, top, bottom, width } = element.getBoundingClientRect()
      return { left, top, bottom, width }
    }
    const key = document.createRange()
    key.selectNodeContents(heading.querySelector('.doc-group-key')!)
    const rows = names.map((name) => [...nav.querySelectorAll('.doc-tree-row')].find((row) => row.textContent?.includes(name))!)
    return {
      nav: rect(nav),
      heading: rect(heading),
      keyLines: new Set([...key.getClientRects()].map((line) => Math.round(line.top))).size,
      headingCut: heading.scrollWidth - heading.clientWidth,
      rows: rows.map(rect),
      sideways: document.documentElement.scrollWidth - window.innerWidth,
    }
  }, titles)
  expect(box.headingCut, 'the Project name stays inside its heading').toBeLessThanOrEqual(0)
  expect(box.keyLines, 'the Project key is not squeezed by a name that wraps').toBeLessThanOrEqual(mostKeyLines)
  expect(box.heading.width, 'the heading has the width of the list').toBeGreaterThan(box.nav.width - 2)
  let above = box.heading
  for (const [index, row] of box.rows.entries()) {
    expect(row.top, `${titles[index]}: below the row it belongs to`).toBeGreaterThanOrEqual(above.bottom - 1)
    expect(Math.abs(row.left - box.nav.left), `${titles[index]}: starts at the list's edge`).toBeLessThan(2)
    expect(row.width, `${titles[index]}: has the width of the list`).toBeGreaterThan(box.nav.width - 2)
    above = row
  }
  expect(box.sideways, 'the page does not scroll sideways').toBeLessThanOrEqual(0)
}

async function checkBothSizes(page: Page, request: APIRequestContext, shot: (name: string) => string) {
  const { workspaceId, projectName, titles } = await makeTree(request)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs`)
  await expect(page.getByRole('heading', { name: 'Doc home' })).toBeVisible()
  await checkLayout(page, projectName, titles, 1)
  await checkRowsStayPut(page, titles)
  await page.screenshot({ path: shot('100') })
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await checkLayout(page, projectName, titles, 2)
  await checkRowsStayPut(page, titles)
  await page.screenshot({ path: shot('200') })
}

test('a long Project name and nested pages stand below each other in the sidebar', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await checkBothSizes(page, request, (name) => info.outputPath(`pfi153-desktop-${name}.png`))
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

  test('a long Project name and nested pages stand below each other', async ({ page, request }, info) => {
    await checkBothSizes(page, request, (name) => info.outputPath(`pfi153-phone-${name}.png`))
  })
})
