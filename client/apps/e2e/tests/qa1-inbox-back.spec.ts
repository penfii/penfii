import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// CA-09: an item opened from far down a long Inbox, then Back, returns to the same place: the pages loaded with "Load more"
// are still there, the list is scrolled as it was, and the opened row has the focus. The Inbox is a person's made for this run:
// a shared account's Inbox gets rows from runs in other engines while this one is away, and the list then (rightly) keeps
// the row in view by moving down by their height.

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'

test('Back from an Inbox item keeps the loaded pages, the scroll and the row', async ({ page, request }) => {
  test.slow()
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 8)
  const project = await owner.createProject(workspace, `e2e inbox back ${tag}`)
  const person = await owner.newPerson(workspace, 'inbox-back')
  const own = await newRequest.newContext({ baseURL })
  try {
    const personId = (await (await apiAs(own, person.email)).me()).id
    const granted = await request.put(`/v1/projects/${project.id}/grants/${personId}`, {
      headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { role: 'EDITOR' },
    })
    expect(granted.ok()).toBe(true)
    // Each assignment is an Inbox row that opens a Ticket on the Work screen (another area than the Inbox).
    for (let index = 1; index <= 65; index += 1) {
      const made = await request.post(`/v1/projects/${project.id}/tickets`, {
        headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
        data: { title: `back-${tag}-${String(index).padStart(3, '0')}`, assigneeId: personId },
      })
      expect(made.ok()).toBe(true)
    }
    // The rows are written after the Tickets (not in the same request): open the Inbox once all of them are there.
    await expect.poll(async () => {
      const page = await own.get(`/v1/workspaces/${workspace}/inbox?state=unread&limit=1`, { headers: { 'x-penfii-client': '1' } })
      return page.ok() ? ((await page.json()) as { unreadCount: number }).unreadCount : -1
    }).toBeGreaterThanOrEqual(65)
  } finally {
    await own.dispose()
  }

  await logIn(page, person.email)
  await page.goto(`/w/${workspace}/inbox`)
  const rows = page.locator('.inbox-row')
  await expect(rows).toHaveCount(30)
  // Item 5: the chips and 보기 옵션 keep the usual space under the header's line.
  const gap = await page.locator('.inbox-toolbar').evaluate((bar) => bar.getBoundingClientRect().top - bar.previousElementSibling!.getBoundingClientRect().bottom)
  expect(gap).toBeGreaterThanOrEqual(12)
  await page.getByRole('button', { name: 'Load more' }).click()
  await expect(rows).toHaveCount(60)
  const target = rows.nth(45)
  const subject = (await target.locator('.inbox-subject').textContent()) ?? ''
  await target.scrollIntoViewIfNeeded()
  const scroller = page.locator('.page-scroll').first()
  const top = await scroller.evaluate((element) => element.scrollTop)
  expect(top).toBeGreaterThan(500)

  await target.locator('.inbox-open').click()
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/work`))
  // The Ticket is on screen and the Inbox is gone before going back.
  await expect(page.getByRole('complementary').getByText(subject.replace(/^\S+ /, ''), { exact: false }).first()).toBeVisible()
  await expect(page.locator('.inbox-row')).toHaveCount(0)
  await page.goBack()

  await expect(rows).toHaveCount(60)
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(top - 40)
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeLessThan(top + 40)
  await expect(rows.nth(45).locator('.inbox-subject')).toHaveText(subject)
  await expect(rows.nth(45).locator('.inbox-open')).toBeFocused()
})
