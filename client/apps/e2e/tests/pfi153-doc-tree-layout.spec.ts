import { randomUUID } from 'node:crypto'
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
  const project = await owner.createProject(workspaceId, projectName)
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

// The key made for the test has 10 characters, the longest there is: at twice the text size it would take more than half of the
// row and may break once.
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
    const toggle = tree.getByRole('button', { name: `Expand: ${title}` })
    if (await toggle.count()) await toggle.click()
  }
  await expect(tree.locator('.doc-tree-row', { hasText: titles[2] })).toBeVisible()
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
  await page.screenshot({ path: shot('100') })
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await checkLayout(page, projectName, titles, 2)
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
