import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-187: a Ticket number typed the way people type it finds the Ticket, a chip or a reset never replays an older
// query, Back restores the search before, and the number of a Ticket the person may not open finds nothing.

async function ticketTitles(request: APIRequestContext, workspaceId: string, q: string): Promise<string[]> {
  const response = await request.get(`/v1/workspaces/${workspaceId}/search`, { params: { q, kind: 'ticket', limit: 50, tz: 'UTC' } })
  expect(response.status()).toBe(200)
  const body = (await response.json()) as { results: Array<{ title: string }> }
  return body.results.map((hit) => hit.title).sort()
}

test.describe('PFI-187: search by Ticket number and keeping the search', () => {
  test('a spaced, lower-case or short number, a previous number, a draft under a chip and the resets, in the page', async ({ page, request, browser }) => {
    test.setTimeout(180_000)
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const tag = randomUUID().slice(0, 6)
    const source = await api.createProject(workspaceId, `QA number ${tag}`)
    const target = await api.createProject(workspaceId, `QA number target ${tag}`)
    const title = `Upload failure notice ${tag}`
    const first = await api.createTicket(source.id, title)
    await api.createTicket(source.id, `Second ticket ${tag}`)
    const [prefix, number] = first.key.split('-')
    expect(number).toBe('001')
    await expect.poll(() => ticketTitles(request, workspaceId, first.key), { timeout: 30_000 }).toEqual([title])

    await logIn(page, accountA.email)
    const box = page.getByRole('textbox', { name: /^Words and filters/ })
    const row = page.getByRole('link', { name: new RegExp(title) })

    // The same Ticket for every way of typing its number.
    for (const typed of [first.key, `${prefix.toLowerCase()} ${number}`, `${prefix} ${number}`, `${prefix}${number}`, `${prefix}-1`]) {
      await page.goto(`/w/${workspaceId}/search?tab=ticket`)
      await box.fill(typed)
      await box.press('Enter')
      await expect(row.first(), typed).toBeVisible()
      await expect(page.getByRole('link', { name: /Second ticket/ })).toHaveCount(0)
    }

    // A chip starts from what is typed in the field: the number is kept, the filter is added, nothing older comes back.
    await page.goto(`/w/${workspaceId}/search?tab=ticket&q=${encodeURIComponent('unrelated words')}`)
    await box.fill(`${prefix} ${number}`)
    await page.getByRole('button', { name: 'Assigned to me' }).click()
    await expect(box).toHaveValue(`${prefix} ${number} assignee:me`)
    await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(`${prefix} ${number} assignee:me`)
    // Nobody is assigned: the search is empty, and the way out keeps the number.
    await expect(page.getByText('No results.')).toBeVisible()
    await page.getByRole('group', { name: 'Filters' }).getByRole('button', { name: 'Reset filters' }).click()
    await expect(box).toHaveValue(`${prefix} ${number}`)
    await expect(row.first()).toBeVisible()
    await page.goBack()
    await expect(box).toHaveValue(`${prefix} ${number} assignee:me`)
    // Leaving the field committed what was typed into the entry the chip started from; the older text is not what Back returns to.
    await page.goBack()
    await expect(box).toHaveValue(`${prefix} ${number}`)
    await expect(page.getByRole('button', { name: 'Assigned to me' })).toHaveAttribute('aria-pressed', 'false')

    // Clear search keeps the filter; Search everything keeps both.
    await page.goto(`/w/${workspaceId}/search?tab=ticket&q=${encodeURIComponent(`${prefix} ${number} assignee:me`)}`)
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(box).toHaveValue('assignee:me')
    await expect(page).toHaveURL(/tab=ticket/)
    // (It is offered where a search finds nothing: here nobody is assigned the Ticket.)
    await page.goto(`/w/${workspaceId}/search?tab=ticket&q=${encodeURIComponent(`${prefix} ${number} assignee:me`)}`)
    await page.getByRole('button', { name: 'Search everything' }).click()
    await expect(page).toHaveURL(/tab=all/)
    await expect(box).toHaveValue(`${prefix} ${number} assignee:me`)

    // The number it had before it moved finds it, and the row says which number matched.
    const moved = await api.moveTicketToProject(first.id, target.id, first.revisionNo)
    expect(moved.ticket.key).not.toBe(first.key)
    await expect.poll(() => ticketTitles(request, workspaceId, `${prefix} ${number}`), { timeout: 30_000 }).toEqual([title])
    await page.goto(`/w/${workspaceId}/search?tab=ticket&q=${encodeURIComponent(`${prefix.toLowerCase()} ${number}`)}`)
    await expect(row.first()).toBeVisible()
    await expect(page.getByText(`Matched its previous number ${first.key}.`)).toBeVisible()

    // Someone who cannot open the Ticket finds nothing under any spelling of its number.
    const context = await browser.newContext()
    const outsider = await context.newPage()
    await logIn(outsider, accountB.email)
    for (const typed of [first.key, `${prefix} ${number}`, `${prefix.toLowerCase()}${number}`, moved.ticket.key, moved.ticket.key.replace('-', ' ')]) {
      expect(await ticketTitles(outsider.request, workspaceId, typed), typed).toEqual([])
    }
    await context.close()
  })
})
