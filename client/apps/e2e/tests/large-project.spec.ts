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
