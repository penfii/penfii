import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-326: what the Board, List, Timeline and Calendar of a large Project cost. Run by hand on a quiet machine, once for
// each size and once for each build (docs/development.md):
//   E2E_MEASURE_TICKETS=1000 client/apps/e2e/run.sh pfi326-measure
// It asks nothing of the screens beyond what v0.8.0 already draws, so the same file measures the build before the change.
// It judges nothing: it writes the table to the run's folder (pfi326-<size>.md and .json).

const TICKETS = Number(process.env.E2E_MEASURE_TICKETS || 0)
/** The server lets one person have this many requests at work. */
const AT_ONCE = 8

type Row = { screen: string; requestBytes: number; nodes: number; longTaskOpenMs: number; heapMb: number; changeSeenMs: number; changeLongTaskMs: number; panelMs: number }

async function send(request: APIRequestContext, method: 'post' | 'patch' | 'put', url: string, data: object) {
  const answer = await request[method](url, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  expect(answer.ok(), `${url}: ${await answer.text()}`).toBe(true)
  const body = await answer.text()
  return (body ? JSON.parse(body) : {}) as { id: string; revisionNo: number }
}

const longTasks = (page: Page) => page.evaluate(() => (window as unknown as { longTaskMs: number }).longTaskMs)

test('the cost of the work screens of a large Project', async ({ page, request, browser }) => {
  test.skip(!TICKETS, 'set E2E_MEASURE_TICKETS to the number of Tickets to measure the screens with')
  test.setTimeout(30 * 60_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = (await send(request, 'post', `/v1/workspaces/${workspaceId}/projects`, { name: `QA measure ${tag}`, teamIds: [], ticketPrefix: `M${tag.toUpperCase()}`.slice(0, 7) })).id
  const hours = [{ from: '09:00', to: '18:00' }]
  await send(request, 'put', `/v1/projects/${project}/calendar`, { expectedVersion: 0, timeZone: 'UTC', definition: { version: 1, week: { mon: hours, tue: hours, wed: hours, thu: hours, fri: hours, sat: [], sun: [] }, holidays: [] } })
  // Every Ticket has a plan and a due date in this month, so the Timeline and the Calendar have all of them to draw.
  const month = new Date().toISOString().slice(0, 7)
  for (let from = 0; from < TICKETS; from += AT_ONCE) {
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, TICKETS - from) }, async (_, n) => {
      const at = from + n
      const day = `${month}-${String((at % 28) + 1).padStart(2, '0')}`
      const ticket = await send(request, 'post', `/v1/projects/${project}/tickets`, { title: `Measured ${at + 1}`, hierarchyKind: 'TASK' })
      await send(request, 'patch', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, dueOn: day, schedule: { plannedStartAt: `${day}T09:00:00Z`, durationMinutes: 60, isScheduleMilestone: false } })
    }))
  }
  // Somebody else, whose change the open screen has to take in.
  const elsewhere = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  await apiAs(elsewhere.request, (await owner.newPerson(workspaceId, 'measure')).email)
  const { id: personId } = await (await elsewhere.request.get('/v1/me')).json() as { id: string }
  await send(request, 'put', `/v1/projects/${project}/grants/${personId}`, { role: 'EDITOR' })

  await logIn(page, accountA.email)
  await page.addInitScript(() => {
    const seen = window as unknown as { longTaskMs: number }
    seen.longTaskMs = 0
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) seen.longTaskMs += entry.duration
    }).observe({ type: 'longtask', buffered: true })
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const asked = new Set<string>()
  let bytes = 0
  cdp.on('Network.requestWillBeSent', (event) => {
    if (new URL(event.request.url).pathname.startsWith('/v1/')) asked.add(event.requestId)
  })
  cdp.on('Network.loadingFinished', (event) => {
    if (asked.has(event.requestId)) bytes += event.encodedDataLength
  })

  const base = `/w/${workspaceId}/projects/${project}`
  const screens = [
    { screen: 'board', url: `${base}/work`, drawn: '.ticket-card', title: '.ticket-card-open', open: '.ticket-card-open' },
    { screen: 'list', url: `${base}/work?layout=list`, drawn: '.list-row', title: '.list-row-title', open: '.list-row-open' },
    { screen: 'timeline', url: `${base}/timeline`, drawn: '.gantt-label', title: '.gantt-title', open: '.gantt-label button' },
    { screen: 'calendar', url: `${base}/timeline?mode=calendar`, drawn: '.tlcalendar-table button', title: '.tlcalendar-table button', open: '.tlcalendar-table button' },
  ]
  const rows: Row[] = []
  for (const { screen, url, drawn, title, open } of screens) {
    bytes = 0
    asked.clear()
    await page.goto(url)
    await expect(page.locator(drawn).first()).toBeVisible({ timeout: 120_000 })
    await page.waitForLoadState('networkidle')
    const requestBytes = bytes
    const nodes = await page.evaluate(() => document.getElementsByTagName('*').length)
    const longTaskOpenMs = await longTasks(page)
    await cdp.send('HeapProfiler.collectGarbage')
    const heap = await cdp.send('Runtime.getHeapUsage')

    // One change by the other person to a Ticket that is on the screen: until its new title shows.
    // (A Ticket changed for an earlier screen no longer has its first title, so it is passed over.)
    const key = (await page.locator(title).filter({ hasText: /Measured \d+/ }).first().innerText()).match(/Measured \d+/)?.[0]
    expect(key, `${screen}: no title to change`).toBeTruthy()
    const answer = await elsewhere.request.get(`/v1/projects/${project}/board`)
    expect(answer.ok(), await answer.text()).toBe(true)
    const found = await answer.json() as { columns: Array<{ tickets: Array<{ id: string; title: string; revisionNo: number }> }> }
    const target = found.columns.flatMap((column) => column.tickets).find((ticket) => ticket.title === key)!
    const changed = `Changed ${screen} ${tag}`
    const before = await longTasks(page)
    let started = performance.now()
    await send(elsewhere.request, 'patch', `/v1/tickets/${target.id}`, { expectedRevision: target.revisionNo, title: changed })
    await expect(page.locator(drawn).filter({ hasText: changed }).first()).toBeVisible({ timeout: 60_000 })
    const changeSeenMs = performance.now() - started
    await page.waitForLoadState('networkidle')
    const changeLongTaskMs = await longTasks(page) - before

    started = performance.now()
    await page.locator(open).first().click()
    await expect(page.locator('.ticket-panel-heading')).toBeAttached({ timeout: 60_000 })
    const panelMs = performance.now() - started

    rows.push({ screen, requestBytes, nodes, longTaskOpenMs: Math.round(longTaskOpenMs), heapMb: Math.round(heap.usedSize / 1e5) / 10, changeSeenMs: Math.round(changeSeenMs), changeLongTaskMs: Math.round(changeLongTaskMs), panelMs: Math.round(panelMs) })
  }
  await elsewhere.close()

  const environment = { tickets: TICKETS, browser: `chromium ${browser.version()}`, cpu: os.cpus()[0]?.model ?? 'unknown', cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), viewport: page.viewportSize() }
  const columns = ['screen', 'requestBytes', 'nodes', 'longTaskOpenMs', 'heapMb', 'changeSeenMs', 'changeLongTaskMs', 'panelMs'] as const
  const table = [
    `Environment: ${JSON.stringify(environment)}`,
    '',
    `| ${columns.join(' | ')} |`,
    `|${columns.map(() => '---').join('|')}|`,
    ...rows.map((row) => `| ${columns.map((column) => row[column]).join(' | ')} |`),
  ].join('\n')
  console.log(table)
  const folder = process.env.E2E_ARTIFACTS_DIR ?? '.'
  writeFileSync(join(folder, `pfi326-${TICKETS}.md`), `${table}\n`)
  writeFileSync(join(folder, `pfi326-${TICKETS}.json`), `${JSON.stringify({ environment, rows }, null, 2)}\n`)
})
