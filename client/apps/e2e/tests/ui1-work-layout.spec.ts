import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// UI round 1, Work: things side by side on one line are on one line. Everything is made for the test (`e2e-ui1-*`).

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

async function project(page: Page) {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const made = await api.createProject(workspaceId, `e2e-ui1-${randomUUID().slice(0, 8)}`)
  return { api, workspaceId, projectId: made.id, base: `/w/${workspaceId}/projects/${made.id}` }
}

/** The middle of an element's first line of text, or of its box when it has none. */
const middle = (target: Locator) => target.evaluate((element) => {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) })
  const text = walker.nextNode()
  const range = document.createRange()
  if (text) range.selectNodeContents(text)
  const box = text ? range.getClientRects()[0]! : element.getBoundingClientRect()
  return box.top + box.height / 2
})

const apart = async (first: Locator, second: Locator) => Math.abs(await middle(first) - await middle(second))

// S-1
test('the + of a Board column is level with the column menu', async ({ page }) => {
  const { base } = await project(page)
  await page.goto(`${base}/work`)
  const column = page.locator('.board-col').first()
  const centre = (box: { y: number; height: number } | null) => box!.y + box!.height / 2
  const add = column.locator('.quick-add-trigger')
  await expect(add).toBeVisible()
  expect(Math.abs(centre(await add.boundingBox()) - centre(await column.locator('.col-menu-trigger').boundingBox()))).toBeLessThanOrEqual(1)
})

// S-3
test('the assignee with a photo of a Table row is on the line of its title', async ({ page, request, playwright, baseURL }) => {
  const { workspaceId, projectId, base } = await project(page)
  // A person of this test's own gets the photo, so no other spec's avatar changes.
  const owner = await apiAs(request, accountA.email)
  const person = await owner.newPerson(workspaceId, 'ui1')
  const own = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true })
  const theirs = await (await apiAs(own, person.email)).me()
  const photo = await own.put('/v1/me/avatar', { headers: { 'x-penfii-client': '1', 'content-type': 'image/png' }, data: PNG })
  expect(photo.status()).toBe(204)
  await own.dispose()
  const headers = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })
  expect((await page.request.put(`/v1/projects/${projectId}/grants/${theirs.id}`, { headers: headers(), data: { role: 'EDITOR' } })).status()).toBeLessThan(300)
  const made = await page.request.post(`/v1/projects/${projectId}/tickets`, { headers: headers(), data: { title: 'e2e ui1 row', assigneeId: theirs.id } })
  expect(made.ok(), await made.text()).toBe(true)
  await page.goto(`${base}/work`)
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  const row = page.locator('tr', { hasText: 'e2e ui1 row' })
  await expect(row.locator('.ticket-assignee img')).toBeVisible()
  expect(await apart(row.locator('.ticket-assignee span:last-child'), row.getByText('e2e ui1 row'))).toBeLessThanOrEqual(1)
})

// S-5
test('the reason a Milestone cannot be deleted is on the line of the Delete button', async ({ page }) => {
  const { api, base, projectId } = await project(page)
  await api.createMilestone(projectId, 'e2e ui1 milestone')
  await page.goto(`${base}/planning`)
  await page.getByRole('tab', { name: 'Milestones' }).or(page.getByRole('button', { name: 'Milestones' })).or(page.getByRole('link', { name: 'Milestones' })).first().click()
  const remove = page.getByRole('button', { name: 'Delete…' })
  await expect(remove).toBeDisabled()
  expect(await apart(remove, page.locator('.planning-actions .field-hint'))).toBeLessThanOrEqual(1)
})

// S-6
test('the categories of the workflow States start at one place', async ({ page }) => {
  const { api, base, projectId } = await project(page)
  // Ten Tickets in the first State and none in the others: the counts have different widths.
  for (let index = 0; index < 10; index += 1) await api.createTicket(projectId, `e2e ui1 ${index}`)
  await page.goto(`${base}/workflow`)
  const rows = page.locator('.wfe-state-rows .wfe-row')
  await expect(rows.first()).toContainText('10')
  const starts = await rows.evaluateAll((all) => all.map((row) => {
    const range = document.createRange()
    range.selectNodeContents(row.children[1]!)
    return Math.round(range.getBoundingClientRect().left)
  }))
  expect(starts.length).toBeGreaterThan(2)
  expect(Math.max(...starts) - Math.min(...starts), JSON.stringify(starts)).toBeLessThanOrEqual(1)
})

// S-7
test.describe('touch', () => {
  test.use({ hasTouch: true })
  test('the State control of a Ticket on a phone is a pill, not a circle', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const { api, base, projectId } = await project(page)
    const ticket = await api.createTicket(projectId, 'e2e ui1 phone')
    await page.goto(`${base}/work?panel=ticket:${ticket.id}`)
    const control = page.locator('header.ticket-panel-head .state-trigger')
    await expect(control).toBeVisible()
    const box = (await control.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(44)
    expect(box.width).toBeGreaterThanOrEqual(box.height + 16)
  })
})

// S-8
test('clearing the Table selection with the keyboard keeps the focus in the Table', async ({ page }) => {
  const { api, base, projectId } = await project(page)
  await api.createTicket(projectId, 'e2e ui1 selected')
  await page.goto(`${base}/work`)
  await page.getByRole('button', { name: 'Table', exact: true }).click()
  await page.locator('tbody input[type=checkbox]').last().check()
  await page.getByRole('button', { name: 'Clear selection' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Clear selection' })).toHaveCount(0)
  await expect(page.locator('table input[type=checkbox]').first()).toBeFocused()
})

// S-2
test('a scrolled Ticket panel names its State once in its head', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 })
  const { api, base, projectId } = await project(page)
  const description = Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1} of a description long enough to scroll.`).join('\n\n')
  const ticket = await api.createTicket(projectId, 'e2e ui1 scrolled', description)
  await page.goto(`${base}/work?panel=ticket:${ticket.id}`)
  const head = page.locator('header.ticket-panel-head')
  await expect(head.locator('.state-trigger')).toBeVisible()
  await page.locator('.ticket-scroll').evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(head.locator('.compact-title-text')).toBeVisible()
  await expect(head.locator('.state-chip')).toHaveCount(1)
})

// S-9
test('the tables of the Planning page stay inside their section', async ({ page }) => {
  const { api, base, projectId } = await project(page)
  const sprint = await api.createSprint(projectId, 'e2e ui1 sprint', '2026-01-05', '2026-01-18')
  await api.createTicket(projectId, 'e2e ui1 planned')
  const started = await api.sprintCommand(sprint.id, 'start', sprint.version)
  await api.sprintCommand(sprint.id, 'complete', started.version)
  await page.goto(`${base}/planning`)
  const table = page.locator('.velocity table')
  await expect(table).toBeVisible()
  const outside = await table.evaluate((element) => element.getBoundingClientRect().right - element.parentElement!.getBoundingClientRect().right)
  expect(outside).toBeLessThanOrEqual(1)
})

// S-14
test('a card moved up with the keyboard stays on the screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  const { api, base, projectId } = await project(page)
  for (let index = 0; index < 20; index += 1) await api.createTicket(projectId, `e2e ui1 card ${index}`)
  await page.goto(`${base}/work`)
  const column = page.locator('.board-col').first()
  const open = column.locator('.task-card', { hasText: 'e2e ui1 card 19' }).locator('.task-card-open')
  await open.focus()
  const at = () => column.locator('.task-card').evaluateAll((all) => all.findIndex((card) => card.textContent!.includes('e2e ui1 card 19')))
  const from = await at()
  expect(from).toBe(19)
  for (let step = 1; step <= 14; step += 1) {
    await page.keyboard.press('Alt+ArrowUp')
    await expect.poll(at).toBe(from - step)
    // The card moves before the server has answered, and takes no second move until then.
    await expect(column.locator('.task-card', { hasText: 'e2e ui1 card 19' })).toHaveAttribute('aria-busy', 'false')
    await expect(open).toBeFocused()
    await expect(open).toBeInViewport({ ratio: 1 })
  }
})

// S-16
test('a reached Milestone without a target date says when it was reached', async ({ page }) => {
  const { api, base, projectId } = await project(page)
  await api.createMilestone(projectId, 'e2e ui1 reached')
  await page.goto(`${base}/planning`)
  await page.getByRole('tab', { name: 'Milestones' }).or(page.getByRole('button', { name: 'Milestones' })).or(page.getByRole('link', { name: 'Milestones' })).first().click()
  await page.getByRole('button', { name: 'Mark reached' }).or(page.getByRole('button', { name: /^Reach/ })).first().click()
  const row = page.locator('article.planning-item', { hasText: 'e2e ui1 reached' })
  await expect(row).toContainText(/Reached on \d{4}-\d{2}-\d{2}/)
})

// S-17
for (const lens of ['work', 'work?layout=table']) {
  test(`the archived Tickets panel is not squeezed under a full ${lens === 'work' ? 'Board' : 'Table'}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    const { api, base, projectId } = await project(page)
    for (let n = 1; n <= 30; n += 1) await api.createTicket(projectId, `e2e ui1 filler ${n}`)
    await page.goto(`${base}/${lens}`)
    await page.getByRole('button', { name: 'Archived Tickets' }).click()
    const panel = page.locator('.archive-panel')
    await expect(panel).toBeVisible()
    await expect(page.locator(lens === 'work' ? '.board-viewport' : '.work-scroll')).toBeVisible()
    await expect(panel.locator('.lifecycle-scroll, .lifecycle-empty, p').last()).toBeVisible()
    // Everything the panel holds is inside its own box: nothing spills behind the columns or rows below it.
    await expect.poll(() => panel.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1)
  })
}

// S-18
test('the add holiday button stays on one line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { base } = await project(page)
  await page.goto(`${base}/settings`)
  const holidays = page.locator('.calendar-holidays')
  const [button, field] = [holidays.getByRole('button', { name: 'Add a holiday' }), holidays.locator('input[type="date"]')]
  await expect(button).toBeVisible()
  expect((await button.boundingBox())!.height).toBeLessThanOrEqual((await field.boundingBox())!.height + 1)
})

// S-19: a window as low as a 400 % zoom (or 200 % of a laptop) still reaches the cards and rows
for (const [width, height] of [[360, 225], [720, 450]] as const) {
  for (const layout of ['board', 'table']) {
    test(`the ${layout} can be reached in a ${width}x${height} window`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      const { api, base, projectId } = await project(page)
      await api.createTicket(projectId, 'e2e ui1 reachable')
      await page.goto(`${base}/work?layout=${layout}`)
      const title = page.locator(layout === 'board' ? '.board-viewport' : '.work-scroll').getByText('e2e ui1 reachable')
      // What a person does: scroll until it is there.
      // (The browser's own call: Playwright's scrollIntoViewIfNeeded moves nothing for this card in WebKit.)
      await title.evaluate((element) => element.scrollIntoView({ block: 'nearest' }))
      await expect(title).toBeInViewport()
      await page.mouse.move(width / 2, height / 2)
      await page.locator('.page-scroll').evaluate((e) => { e.scrollTop = 0 })
      await expect.poll(async () => {
        await page.mouse.wheel(0, height)
        return page.locator(layout === 'board' ? '.board-viewport' : '.work-scroll').evaluate((e) => e.clientHeight)
      }).toBeGreaterThanOrEqual(100)
    })
  }
}

// S-21
test('a confirm dialog can be read in a 360x225 window before it is confirmed', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 225 })
  const { base } = await project(page)
  await page.goto(`${base}/settings`)
  await page.getByRole('button', { name: 'Move to the trash' }).click()
  const dialog = page.locator('dialog[open]')
  const first = dialog.locator('.dialog-body p').first()
  // UI-2: it opens at its top, not scrolled down to the button that has the focus.
  await expect(dialog.getByRole('heading').first()).toBeInViewport({ ratio: 1 })
  // Not under the pinned title or buttons: what is on top at the text's first and last line is the text itself.
  await expect.poll(() => first.evaluate((element) => {
    element.scrollIntoView({ block: 'center' })
    const box = element.getBoundingClientRect()
    return [box.top + 4, box.bottom - 4].every((y) => element.contains(document.elementFromPoint(box.left + 8, y)))
  })).toBe(true)
  const cancel = dialog.getByRole('button', { name: 'Cancel' })
  await cancel.scrollIntoViewIfNeeded()
  await cancel.click()
  await expect(dialog).toHaveCount(0)
})

// UI-2: where the row has room, two people whose names start alike can be told apart.
test('an assignee name of ordinary length is read whole in the Table', async ({ page }) => {
  const { api, base, projectId } = await project(page)
  const ticket = await api.createTicket(projectId, 'e2e ui2 assignee')
  const patched = await page.request.patch(`/v1/tickets/${ticket.id}`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { expectedRevision: ticket.revisionNo, assigneeId: (await api.me()).id },
  })
  expect(patched.ok(), await patched.text()).toBe(true)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${base}/work?layout=table`)
  const name = page.locator('.col-assignee .ticket-assignee span:last-child')
  await expect(name).toBeVisible()
  const cut = await name.evaluate((element) => {
    element.textContent = 'QA client member1'
    return element.scrollWidth - element.clientWidth
  })
  expect(cut, 'the name is cut off by this many pixels').toBeLessThanOrEqual(0)
})

// UI-2: the row under the States list that adds a state.
test('the add-state form of the workflow editor stands in line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { base } = await project(page)
  await page.goto(`${base}/workflow`)
  const form = page.locator('form.wfe-state-add')
  const box = async (target: Locator) => (await target.boundingBox())!
  const select = await box(form.locator('select'))
  const button = await box(form.getByRole('button'))
  const hint = await box(form.locator('.field-hint'))
  expect.soft(Math.abs(select.y + select.height - (button.y + button.height)), 'the choice and the button end on one line').toBeLessThanOrEqual(1)
  expect.soft(hint.y, 'the explanation is under them, not between them').toBeGreaterThanOrEqual(select.y + select.height)
  const list = await box(page.locator('form.wfe-state-add').locator('xpath=preceding-sibling::ul'))
  expect.soft((await box(form)).y - (list.y + list.height), 'room between the last state and the line above the form').toBeGreaterThanOrEqual(4)
})

// UI-2: a text with its "edit" button under it (a Sprint's goal, a Milestone's description).
test('a Sprint goal stands apart from the button that edits it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { base, projectId } = await project(page)
  const made = await page.request.post(`/v1/projects/${projectId}/sprints`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { name: 'e2e ui2 sprint', goal: 'e2e ui2 goal', startsOn: '2027-01-04', endsOn: '2027-01-17' },
  })
  expect(made.ok(), await made.text()).toBe(true)
  await page.goto(`${base}/planning`)
  const goal = page.locator('.short-markdown-view').filter({ hasText: 'e2e ui2 goal' })
  const button = goal.locator('xpath=following-sibling::button')
  await expect(button).toBeVisible()
  const gap = (await button.boundingBox())!.y - ((await goal.boundingBox())!.y + (await goal.boundingBox())!.height)
  expect(gap, 'room between the goal and its button').toBeGreaterThanOrEqual(6)
})

// UI-2: a long column is read to its end with its State and count still in view, and the "+" still at hand.
test('the header of a long Board column stays in view while the Board scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 })
  const { base, projectId } = await project(page)
  for (let n = 1; n <= 9; n += 1) {
    const made = await page.request.post(`/v1/projects/${projectId}/tickets`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { title: `e2e ui2 card ${n}` },
    })
    expect(made.ok(), await made.text()).toBe(true)
  }
  await page.goto(`${base}/work`)
  const column = page.locator('.board-col').first()
  await expect(column.locator('.ticket-card')).toHaveCount(9)
  const viewport = page.locator('.board-viewport')
  await viewport.evaluate((element) => { element.scrollTop = element.scrollHeight })
  const top = (await viewport.boundingBox())!.y
  for (const part of [column.locator('h2 .board-col-name'), column.locator('h2 .board-count'), column.locator('.quick-add-trigger')]) {
    const box = (await part.boundingBox())!
    expect(box.y, 'still below the top of what is seen').toBeGreaterThanOrEqual(top)
    // Nothing that scrolled past is painted over it.
    expect(await part.evaluate((element) => {
      const at = element.getBoundingClientRect()
      const hit = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2)
      return hit !== null && (element.contains(hit) || hit.contains(element))
    }), 'on top').toBe(true)
  }
  // The header wears the column's colour, also while a card is over the column.
  const colour = (element: Element) => `${getComputedStyle(element).backgroundColor} ${getComputedStyle(element).backgroundImage}`
  const plain = await column.evaluate(colour)
  await column.evaluate((element) => element.classList.add('drop-over'))
  const over = await column.evaluate(colour)
  expect(over, 'the column is tinted').not.toBe(plain)
  expect(await column.locator('.board-col-head').evaluate(colour)).toBe(over)
  await column.evaluate((element) => element.classList.remove('drop-over'))
  // A card reached by the keyboard is not left under the header.
  await column.locator('.ticket-card').first().getByRole('button').first().focus()
  const head = (await column.locator('.board-col-head').boundingBox())!
  const card = (await column.locator('.ticket-card').first().boundingBox())!
  expect(card.y, 'the focused card starts below the header').toBeGreaterThanOrEqual(head.y + head.height - 1)
})

// 2-C-15
test('a Work sheet on a phone has its title once', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { base } = await project(page)
  await page.goto(`${base}/work`)
  for (const name of ['Filter', 'Sort and group', 'Display']) {
    await page.getByRole('button', { name, exact: true }).click()
    const sheet = page.getByRole('dialog', { name })
    await expect(sheet.getByText(name, { exact: true }).filter({ visible: true })).toHaveCount(1)
    await sheet.getByRole('button', { name: 'Close' }).click()
    await expect(sheet).toHaveCount(0)
  }
})
