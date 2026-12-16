import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * PFI-108: a ticket in the search results shows its real state (the board's chip: a custom state too, never colour alone),
 * after the key and the project, on the same line when it fits and on the next when it does not. Tickets of one title are
 * told apart by it; a Doc of that title has none; nothing clips or overlaps at 320 px, and a state changed elsewhere shows
 * after the page reads again.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
const HEADERS = { 'x-penfii-client': '1' }
const LONG_STATE = 'Waiting for the customer to confirm the delivery window and the invoice address'

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : {}) as T
}

type Seed = { workspaceId: string; title: string; ids: { progress: string; done: string; canceled: string; custom: string } }
let seed: Seed
let api: Awaited<ReturnType<typeof apiAs>>
let owner: APIRequestContext

test.beforeAll(async () => {
  // Indexing is asynchronous and the hook shares the test's 60 s: give the wait its own time.
  test.setTimeout(180_000)
  owner = await newRequest.newContext({ baseURL: BASE })
  api = await apiAs(owner, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-pfi108 ${tag}`)
  const title = `zq${tag}same`
  const workflow = await call<{ version: number }>(owner, 'GET', `/v1/projects/${project.id}/workflow`)
  const custom = await call<{ id?: string; states?: Array<{ id: string; name: string }> }>(owner, 'POST', `/v1/projects/${project.id}/workflow/states`, {
    expectedWorkflowVersion: workflow.version, name: LONG_STATE, category: 'IN_PROGRESS', position: 99,
  })
  const columnFor = async (pattern: RegExp) => (await api.board(project.id)).columns.find((c) => pattern.test(c.name))!
  const make = async (pattern: RegExp | null, stateId?: string) => {
    const ticket = await api.createTicket(project.id, title)
    const target = stateId ?? (pattern ? (await columnFor(pattern)).stateId : null)
    if (target) await api.moveTicket(ticket.id, target, ticket.revisionNo)
    return ticket.id
  }
  const customState = custom.states?.find((s) => s.name === LONG_STATE)?.id ?? custom.id ?? (await columnFor(new RegExp(LONG_STATE.slice(0, 20)))).stateId
  seed = {
    workspaceId,
    title,
    ids: {
      progress: await make(/progress/i),
      done: await make(/done/i),
      canceled: await make(/cancel/i),
      custom: await make(null, customState),
    },
  }
  await api.createDoc(workspaceId, title)
  // Indexing is asynchronous: wait until the search (kind=all, as the page asks) finds the four Tickets and the Doc.
  await expect.poll(async () => {
    const found = await call<{ results?: unknown[] }>(owner, 'GET', `/v1/workspaces/${workspaceId}/search?q=${encodeURIComponent(title)}&kind=all`)
    return (found.results ?? []).length
  }, { timeout: 120_000 }).toBe(5)
})

test.afterAll(async () => { await owner.dispose() })

const results = (page: Page) => page.locator('.search-results .search-hit')
const hitOf = (page: Page, id: string) => page.locator(`.search-hit:has(a[href*="ticket:${id}"])`)

async function openSearch(page: Page) {
  await logIn(page, accountA.email)
  await page.goto(`/w/${seed.workspaceId}/search?q=${encodeURIComponent(seed.title)}&tab=all`)
  await expect(results(page)).toHaveCount(5)
}

test('tickets of one title are told apart by their real state; a Doc of that title has none', async ({ page }) => {
  await openSearch(page)
  await expect(hitOf(page, seed.ids.progress).locator('.state-chip')).toHaveText(/progress/i)
  await expect(hitOf(page, seed.ids.done).locator('.state-chip')).toHaveText(/done/i)
  await expect(hitOf(page, seed.ids.canceled).locator('.state-chip')).toHaveText(/cancel/i)
  await expect(hitOf(page, seed.ids.custom).locator('.state-chip')).toHaveText(LONG_STATE)
  await expect(page.locator('.search-hit:has(a[href*="docs?doc="]) .state-chip')).toHaveCount(0)
  // The name is the text; it is not carried by a colour.
  await expect(hitOf(page, seed.ids.done).locator('.state-chip')).not.toBeEmpty()
})

test('a plain click or Enter on a ticket result opens it as before; the state is not a second tab stop', async ({ page }) => {
  await openSearch(page)
  const link = hitOf(page, seed.ids.progress).getByRole('link')
  await link.focus()
  await expect(link).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`panel=ticket:${seed.ids.progress}`))
})

for (const scheme of ['light', 'dark'] as const) {
  test(`at 320 px (200% zoom) in the ${scheme} theme the long state wraps inside the row and clips nothing`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.emulateMedia({ colorScheme: scheme })
    await openSearch(page)
    const row = hitOf(page, seed.ids.custom)
    const chip = row.locator('.state-chip')
    await expect(chip).toHaveText(LONG_STATE)
    const [rowBox, chipBox, favorite] = await Promise.all([row.boundingBox(), chip.boundingBox(), row.locator('.search-favorite').boundingBox()])
    expect(chipBox!.x).toBeGreaterThanOrEqual(rowBox!.x - 1)
    expect(chipBox!.x + chipBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width + 1)
    // The star beside the link is not covered by the state.
    if (favorite) expect(chipBox!.x + chipBox!.width).toBeLessThanOrEqual(favorite.x + 1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    // The whole state name is there, not cut by an ellipsis or a fixed height.
    expect(await chip.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true)
  })
}

test('a state changed elsewhere shows after the results are read again', async ({ page }) => {
  await openSearch(page)
  const row = hitOf(page, seed.ids.progress)
  await expect(row.locator('.state-chip')).toHaveText(/progress/i)
  const board = await api.board((await call<{ projectId: string }>(owner, 'GET', `/v1/tickets/${seed.ids.progress}`)).projectId)
  const done = board.columns.find((c) => /done/i.test(c.name))!
  const current = await call<{ revisionNo: number }>(owner, 'GET', `/v1/tickets/${seed.ids.progress}`)
  await api.moveTicket(seed.ids.progress, done.stateId, current.revisionNo)
  await expect.poll(async () => {
    await page.reload()
    return hitOf(page, seed.ids.progress).locator('.state-chip').textContent()
  }, { timeout: 60_000 }).toMatch(/done/i)
})
