import { randomUUID } from 'node:crypto'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'
import { expectReachableByScrolling, fitScaledWindow, pageSideways, scaleFacts, scaledProject, scaledViewport } from '../support/scaled'
import { expect, test } from '../support/test'

/**
 * PFI-143 (the Doc's save status on a line of its own) and PFI-146 (charts keep the reader's text size and scroll inside their
 * own box), in a browser at a 200 % and a 400 % scale (the projects `*-zoom200` / `*-zoom400`, see pfi115-zoom-ticket-chip).
 */
test.beforeEach(async ({}, info) => {
  const { real, scale, engine } = scaledProject(info)
  info.annotations.push({ type: 'scaling', description: real ? `${engine} started at a real device-pixel scale of ${scale}` : `${engine}: SUBSTITUTE (CSS viewport + DPR ${scale} from the context, not a zoomed window)` })
})

/** The smallest height a letter box of the chart's text has, in CSS px: a chart shrunk to fit would make it small. */
const smallestText = (scope: Locator) => scope.locator('text').evaluateAll((all) => {
  const heights = all.filter((node) => (node.textContent ?? '').trim().length > 0).map((node) => node.getBoundingClientRect().height)
  return heights.length === 0 ? 0 : Math.min(...heights)
})

async function noSideways(page: Page) {
  const sideways = await pageSideways(page)
  expect(sideways.page, 'the page itself does not scroll sideways').toBeLessThanOrEqual(sideways.window)
}

test('PFI-143: the Doc\'s save status is on a line of its own, whole, and the buttons stay reachable', async ({ page, request }, info) => {
  const { scale } = scaledProject(info)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-zoom-status ${randomUUID().slice(0, 6)} with a title that is long enough to want the whole bar`
  const doc = await api.createDoc(workspaceId, title)
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  expect((await scaleFacts(page)).devicePixelRatio).toBe(scale)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const status = page.locator('#doc-edit-status')
  await expect(status).toContainText(/^Saved ·/)
  const bar = page.locator('.doc-topbar')
  const above = [bar.locator('.doc-crumb'), bar.locator('.doc-actions')]
  const time = status.locator('.doc-status-time')
  // Edit puts the caret in the text, and on a very short window the page scrolls there once (the bars scroll with it,
  // UI-1-R-6): only then does a scroll back to the bar stay, and only there is what follows measured.
  await expect(page.locator('[data-doc-editor] textarea.md-textarea')).toBeFocused()
  await expect.poll(() => bar.evaluate((element) => { element.scrollIntoView({ block: 'start' }); return element.getBoundingClientRect().top >= 0 })).toBe(true)

  // On its own line: under the path, as wide as the bar, nothing beside it; the sentence is not cut and the time is in one piece.
  const [barBox, statusBox, timeBox] = await Promise.all([bar.boundingBox(), status.boundingBox(), time.boundingBox()])
  // Under what is shown of the path and the buttons (a phone-sized window hides the path), never beside them.
  const aboveBottom = Math.max(...(await Promise.all(above.map(async (part) => { const box = await part.boundingBox(); return box ? box.y + box.height : 0 }))))
  expect(aboveBottom, 'the path or the buttons are shown').toBeGreaterThan(0)
  expect(statusBox!.y, 'below the path and the buttons').toBeGreaterThanOrEqual(aboveBottom - 1)
  expect(statusBox!.x + statusBox!.width, 'inside the bar').toBeLessThanOrEqual(barBox!.x + barBox!.width + 1)
  expect(statusBox!.width, 'the whole line of the bar').toBeGreaterThan((barBox!.width - 48) * 0.9)
  expect(await status.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'the status text is not clipped').toBe(true)
  const lineHeight = await time.evaluate((node) => parseFloat(getComputedStyle(node).lineHeight) || node.getBoundingClientRect().height)
  expect(timeBox!.height, 'the time is on one line').toBeLessThanOrEqual(lineHeight * 1.5)
  // The buttons stay reachable, and the text is not squeezed under the size set.
  await expectReachableByScrolling(page.getByRole('button', { name: 'Finish editing' }))
  await expectReachableByScrolling(page.getByRole('button', { name: 'Save', exact: true }))
  await noSideways(page)
  await page.screenshot({ path: info.outputPath(`pfi143-status-${info.project.name}.png`) })

  // After a change the status says it is unsaved on the same line, and the page does not move sideways.
  const editor = page.locator('[data-doc-editor] textarea.md-textarea')
  await editor.fill('A change')
  await expect(status).toContainText('Unsaved')
  // Typing keeps the caret in view, so the page may have scrolled: status and bar are read at one and the same place.
  const below = await status.evaluate((node) => {
    node.closest('.doc-topbar')!.scrollIntoView({ block: 'start' })
    const parts = [...node.closest('.doc-topbar')!.querySelectorAll('.doc-crumb, .doc-actions')].map((part) => part.getBoundingClientRect()).filter((box) => box.height > 0)
    return node.getBoundingClientRect().top - Math.max(...parts.map((box) => box.bottom))
  })
  expect(below, 'still below the path and the buttons').toBeGreaterThanOrEqual(-1)
  await noSideways(page)
})

test('PFI-146: the Gantt chart keeps its text size and scrolls in its own box, not the page', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-zoom-gantt ${randomUUID().slice(0, 6)}`)
  const day = new Date().toISOString().slice(0, 10)
  // The Gantt needs a work calendar to lay the plans out.
  const hours = [{ from: '09:00', to: '18:00' }]
  const calendar = await request.put(`/v1/projects/${project.id}/calendar`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { expectedVersion: 0, timeZone: 'UTC', definition: { version: 1, week: { mon: hours, tue: hours, wed: hours, thu: hours, fri: hours, sat: [], sun: [] }, holidays: [] } } })
  expect(calendar.ok(), await calendar.text()).toBe(true)
  for (const [i, name] of ['Plan the release', 'Write the guide', 'Check the build'].entries()) {
    const made = await request.post(`/v1/projects/${project.id}/tickets`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { title: name, schedule: { plannedStartAt: `${day}T00:00:00Z`, durationMinutes: 540 * 20 * (i + 1) } },
    })
    expect(made.status(), await made.text()).toBe(201)
  }
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/timeline`)
  const chart = page.locator('.gantt-scroll')
  await expect(chart).toBeVisible()
  await expect(page.locator('[data-gantt-bar]').first()).toBeVisible()
  // The chart is wider than its box, so it scrolls inside the box (which can be focused and is named); it is not drawn smaller.
  expect(await chart.evaluate((node) => node.scrollWidth > node.clientWidth), 'the chart scrolls inside its box').toBe(true)
  await expect(chart).toHaveAttribute('tabindex', '0')
  expect(await smallestText(chart), 'the chart text is not shrunk to fit').toBeGreaterThanOrEqual(9)
  await noSideways(page)
  const before = await chart.evaluate((node) => node.scrollLeft)
  await chart.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => chart.evaluate((node) => node.scrollLeft)).toBeGreaterThan(before)
  await noSideways(page)
  await page.screenshot({ path: info.outputPath(`pfi146-gantt-${info.project.name}.png`) })
})

/** The workflow editor shows its graph only wider than the phone layout (640 CSS px), where a window at 200 % or 400 % never is. */
const GRAPH_MIN_WIDTH = 641

/**
 * Widens the CSS width of the window while the device-pixel scale stays: Firefox and WebKit take a new viewport size; Chromium is
 * launched with a window size and no viewport (a viewport override there would reset the scale to 1), so its metrics are overridden.
 */
async function widenScaledWindow(page: Page, info: TestInfo, width: number) {
  const { scale, engine } = scaledProject(info)
  const { height } = scaledViewport(scale)
  if (engine === 'chromium') {
    const session = await page.context().newCDPSession(page)
    await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
  } else {
    await page.setViewportSize({ width, height })
  }
}

test('PFI-146: the workflow graph keeps its text size and scrolls in its own box, not the page', async ({ page, request }, info) => {
  const { scale } = scaledProject(info)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-zoom-graph ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/workflow`)
  expect((await scaleFacts(page)).devicePixelRatio).toBe(scale)
  await page.getByRole('tab', { name: 'Transitions' }).click()
  // At the window's own width (640 or 320 CSS px) the editor is in its phone layout: the list, with the reason the graph is not offered.
  await expect(page.getByRole('note').filter({ hasText: 'On a narrow screen the list is shown instead of the graph.' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Graph', exact: true })).toHaveCount(0)
  await noSideways(page)
  await expectReachable(page.getByRole('tab', { name: 'Transitions' }))
  await page.screenshot({ path: info.outputPath(`pfi146-graph-list-${info.project.name}.png`) })
  // The graph itself, as soon as the window is wide enough to offer it, at the same device-pixel scale.
  await widenScaledWindow(page, info, GRAPH_MIN_WIDTH)
  expect(await scaleFacts(page), 'the window is wider and the scale is the same').toMatchObject({ innerWidth: GRAPH_MIN_WIDTH, devicePixelRatio: scale })
  await page.getByRole('button', { name: 'Graph', exact: true }).click()
  const wrap = page.locator('.wfe-graph-wrap')
  const graph = wrap.locator('svg').first()
  await expect(graph).toBeVisible()
  expect(await smallestText(wrap), 'the graph text is not shrunk to fit').toBeGreaterThanOrEqual(9)
  expect(await graph.evaluate((node) => node.getBoundingClientRect().width), 'the graph keeps at least 40rem').toBeGreaterThanOrEqual(600)
  await noSideways(page)
  await expectReachable(page.getByRole('button', { name: 'Graph', exact: true }))
  await page.screenshot({ path: info.outputPath(`pfi146-graph-${info.project.name}.png`) })
})
