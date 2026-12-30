import { randomUUID } from 'node:crypto'
import axe from 'axe-core'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-228: 600 Tickets in one column. The screens draw the first ones and more on request; a card can be dragged, and a
// link to the 500th Ticket shows it without drawing the 499 before it.

test('a column of 600 Tickets draws its first cards, a Table its first rows', async ({ page, request }) => {
  test.setTimeout(120_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const headers = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })
  const made = await request.post(`/v1/workspaces/${workspaceId}/projects`, { headers: headers(), data: { name: `QA large ${tag}`, teamIds: [], ticketPrefix: `G${tag.toUpperCase()}`.slice(0, 7) } })
  expect(made.ok()).toBe(true)
  const project = (await made.json() as { id: string }).id
  const ids: string[] = []
  for (let from = 0; from < 600; from += 20) {
    ids.push(...await Promise.all(Array.from({ length: 20 }, async (_, n) => {
      const answer = await request.post(`/v1/projects/${project}/tickets`, { headers: headers(), data: { title: `Card ${from + n + 1}`, hierarchyKind: 'TASK' } })
      expect(answer.ok()).toBe(true)
      return (await answer.json() as { id: string }).id
    })))
  }
  await logIn(page, accountA.email)
  const work = `/w/${workspaceId}/projects/${project}/work`
  const cards = page.locator('.ticket-card')
  const nodes = () => page.evaluate(() => document.getElementsByTagName('*').length)

  await page.goto(work)
  await expect(cards).toHaveCount(50)
  await expect(page.getByRole('button', { name: /\(50\/600\)/ })).toBeVisible()
  expect(await nodes()).toBeLessThan(6_000)
  await page.evaluate(axe.source)
  const violations = await page.evaluate(async () => (await (window as unknown as { axe: { run: (context: object) => Promise<{ violations: Array<{ id: string }> }> } }).axe.run({ include: [['.load-more']] })).violations.map((violation) => violation.id))
  expect(violations).toEqual([])

  // The card with the focus is not clipped, or its focus ring would not be seen.
  await expect(cards.first()).toHaveCSS('content-visibility', 'auto')
  await cards.first().locator('.ticket-card-open').focus()
  await expect(cards.first()).toHaveCSS('content-visibility', 'visible')

  // Dragging the third card above the first keeps the column drawn the same way.
  const third = await cards.nth(2).getAttribute('data-ticket-id')
  await cards.nth(2).dragTo(cards.first(), { targetPosition: { x: 20, y: 4 } })
  await expect(cards.first()).toHaveAttribute('data-ticket-id', third!)
  await expect(cards).toHaveCount(50)

  // The 500th of the column, by a link: drawn apart with its place.
  const order = await page.request.get(`/v1/projects/${project}/board`).then(async (answer) => (await answer.json() as { columns: Array<{ tickets: Array<{ id: string }> }> }).columns.flatMap((column) => column.tickets.map((ticket) => ticket.id)))
  await page.goto(`${work}?panel=ticket:${order[499]}`)
  await expect(page.getByText('500 / 600')).toBeVisible()
  await expect(cards).toHaveCount(51)

  await page.goto(`${work}?layout=table&d=1&group=NONE`)
  await expect(page.locator('.work-table tbody tr[data-ticket-id]')).toHaveCount(200)
  expect(await nodes()).toBeLessThan(12_000)
  expect(ids).toHaveLength(600)
})

// PFI-326: the Timeline draws the first 200 lines. "Show more" works from the keyboard, a link shows the 500th line, and
// the number drawn and the place on the page are still there after a reload and after Back.
test('a Timeline of 600 planned Tickets draws its first 200 lines', async ({ page, context, request }) => {
  test.setTimeout(150_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const headers = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })
  const made = await request.post(`/v1/workspaces/${workspaceId}/projects`, { headers: headers(), data: { name: `QA timeline ${tag}`, teamIds: [], ticketPrefix: `T${tag.toUpperCase()}`.slice(0, 7) } })
  expect(made.ok()).toBe(true)
  const project = (await made.json() as { id: string }).id
  // A work calendar, so that a duration has an end and each line has a bar.
  const hours = [{ from: '09:00', to: '18:00' }]
  const calendar = await request.put(`/v1/projects/${project}/calendar`, { headers: headers(), data: { expectedVersion: 0, timeZone: 'UTC', definition: { version: 1, week: { mon: hours, tue: hours, wed: hours, thu: hours, fri: hours, sat: [], sun: [] }, holidays: [] } } })
  expect(calendar.ok(), await calendar.text()).toBe(true)
  const ids: string[] = []
  const day = new Date().toISOString().slice(0, 10)
  for (let from = 0; from < 600; from += 20) {
    ids.push(...await Promise.all(Array.from({ length: 20 }, async (_, n) => {
      const answer = await request.post(`/v1/projects/${project}/tickets`, { headers: headers(), data: { title: `Line ${from + n + 1}`, hierarchyKind: 'TASK' } })
      expect(answer.ok()).toBe(true)
      const ticket = await answer.json() as { id: string; revisionNo: number }
      const planned = await request.patch(`/v1/tickets/${ticket.id}`, { headers: headers(), data: { expectedRevision: ticket.revisionNo, schedule: { plannedStartAt: `${day}T01:00:00Z`, durationMinutes: 60, isScheduleMilestone: false } } })
      expect(planned.ok(), await planned.text()).toBe(true)
      return ticket.id
    })))
  }
  await logIn(page, accountA.email)
  const timeline = `/w/${workspaceId}/projects/${project}/timeline`
  const lines = page.locator('.gantt-label')
  const nodes = () => page.evaluate(() => document.getElementsByTagName('*').length)
  const place = () => page.evaluate(() => Math.round(document.querySelector('.page-scroll')!.scrollTop))

  await page.goto(timeline)
  await expect(lines).toHaveCount(200)
  await expect(page.locator('[data-gantt-bar]')).toHaveCount(200)
  expect(await nodes()).toBeLessThan(12_000)
  const order = await lines.evaluateAll((all) => all.map((line) => line.getAttribute('data-ticket-id')!))

  // Coming into view draws the next hundred by itself; the button, still focused and now far below, draws one more on Enter.
  await page.getByRole('button', { name: /\(200\/600\)/ }).focus()
  await expect(lines).toHaveCount(300)
  await page.keyboard.press('Enter')
  await expect(lines).toHaveCount(400)
  await expect(lines.nth(300).locator('button')).toBeFocused()

  const left = await place()
  expect(left).toBeGreaterThan(0)
  await page.reload()
  await expect(lines).toHaveCount(400)
  await expect.poll(place).toBe(left)
  await page.getByRole('link', { name: 'Work', exact: true }).first().click()
  await expect(page).toHaveURL(/\/work/)
  await page.goBack()
  await expect(lines).toHaveCount(400)
  await expect.poll(place).toBe(left)

  // A line past the limit, by a link: drawn apart with its place, and on screen.
  const far = ids.find((id) => !order.includes(id))!
  // In a tab of its own, as a link from elsewhere is opened.
  const linked = await context.newPage()
  await linked.goto(`${timeline}?panel=ticket:${far}`)
  await expect(linked.locator('.gantt-label')).toHaveCount(201)
  await expect(linked.locator(`[data-gantt-label="${far}"]`)).toBeInViewport()
  await expect(linked.getByText(/^\d+ \/ 600$/)).toBeVisible()
})
