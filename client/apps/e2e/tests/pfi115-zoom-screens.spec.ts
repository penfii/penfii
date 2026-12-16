import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { fitScaledWindow, scaleFacts, scaledProject } from '../support/scaled'
import { expect, test } from '../support/test'

/**
 * PFI-115: the representative screens (Home, Board, Planning with a Sprint report, Docs page and its editor, channel and thread,
 * Settings, Automation) in a browser at a 200 % and a 400 % scale (see `playwright.config.ts`: Chromium and Firefox are real
 * device-pixel scales, WebKit is a CSS-size + DPR substitute and is annotated so). Per screen: the page does not scroll sideways,
 * no control is outside the window unless a region that scrolls sideways on its own holds it (a board, a table, code), and the
 * region that scrolls on its own still shows at least two lines of text (48 CSS px; the value of each screen is in the JSON). Before PFI-115 the chat's message list was 24-25 CSS px at 320 x 256 and the Ticket detail had none. Numbers go to
 * `pfi115-screens-<project>.json` next to the screenshots. Data: `e2e-pfi115-*`.
 */
async function fixture(request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-pfi115-${tag}`)
  const tickets = []
  for (let i = 0; i < 8; i += 1) tickets.push(await api.createTicket(project.id, i === 0 ? `e2e-pfi115 ${'a long title that has to wrap '.repeat(3)}` : `e2e-pfi115 ticket ${i}`))
  const started = await api.createSprint(project.id, `e2e-pfi115 report sprint ${tag}`, '2026-12-01', '2026-12-28')
  for (const ticket of tickets.slice(0, 4)) {
    const assigned = await request.post(`/v1/tickets/${ticket.id}/commands/assign-sprint`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { sprintId: started.id } })
    expect(assigned.status()).toBeLessThan(300)
  }
  await api.sprintCommand(started.id, 'start', started.version)
  const doc = await api.createDoc(workspaceId, `e2e-pfi115 doc ${tag}`)
  const channel = await api.createChannel(workspaceId, `e2e-pfi115-${tag}`)
  const root = await (await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, data: { bodyMd: `e2e-pfi115 root ${tag}`, threadRootId: null, replyToId: null } })).json() as { id: string }
  return { workspaceId, projectId: project.id, docId: doc.id, conversationId: channel.conversationId, rootId: root.id }
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const root = document.scrollingElement ?? document.documentElement
    const name = (element: Element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join('')}`
    const visible = (element: Element) => {
      const style = getComputedStyle(element)
      const box = element.getBoundingClientRect()
      return style.visibility !== 'hidden' && style.display !== 'none' && box.width > 0 && box.height > 0
    }
    const clips = (element: Element) => /(auto|scroll|hidden|clip)/.test(getComputedStyle(element).overflowX)
    // The room to read: the screen's own reading regions (the message list of a channel or thread, the page area of every other screen),
    // as much of each as is in the window. Bars in the flow (header, context bar, message box) take their height from them.
    const shown = (element: Element) => Math.round(Math.min(element.getBoundingClientRect().bottom, vh) - Math.max(element.getBoundingClientRect().top, 0))
    const reading = [...document.querySelectorAll('.scroller, .page-scroll')].filter(visible).map((element) => `${name(element)}=${shown(element)}`)
    const readHeight = Math.min(vh, ...[...document.querySelectorAll('.scroller, .page-scroll')].filter(visible).map(shown))
    const cutOff: string[] = []
    for (const control of document.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')) {
      if (!visible(control)) continue
      const box = control.getBoundingClientRect()
      if (box.right <= vw + 1 && box.left >= -1) continue
      let held = false
      for (let up = control.parentElement; up && up !== document.body; up = up.parentElement) if (clips(up)) { held = true; break }
      if (!held) cutOff.push((control.getAttribute('aria-label') ?? control.textContent ?? name(control)).trim().slice(0, 40))
    }
    return {
      window: `${vw}x${vh}`,
      pageOverflowX: Math.max(0, root.scrollWidth - vw),
      readHeight: Math.round(readHeight),
      reading,
      cutOff: cutOff.slice(0, 5),
    }
  })
}

test('the representative screens fit the window, do not scroll sideways and leave room to read', async ({ page, request }, info) => {
  test.slow()
  const { real, scale, engine } = scaledProject(info)
  info.annotations.push({ type: 'scaling', description: real ? `${engine} started at a real device-pixel scale of ${scale}` : `${engine}: SUBSTITUTE (CSS size + DPR from the context)` })
  const f = await fixture(request)
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  const w = `/w/${f.workspaceId}`
  const p = `${w}/projects/${f.projectId}`
  const screens: Array<[string, string]> = [
    ['home', w],
    ['board', `${p}/work?layout=board`],
    ['planning-report', `${p}/planning`],
    ['doc', `${w}/docs?doc=${f.docId}`],
    ['doc-edit', `${w}/docs?doc=${f.docId}&edit=1`],
    ['channel', `${w}/c/${f.conversationId}`],
    ['thread', `${w}/c/${f.conversationId}/t/${f.rootId}`],
    ['settings-profile', `${w}/settings`],
    ['settings-appearance', `${w}/settings/appearance`],
    ['automation', `${w}/automation`],
  ]
  const facts = await scaleFacts(page)
  const rows: Array<Record<string, unknown>> = []
  for (const [name, path] of screens) {
    await page.goto(path)
    await expect(page.getByRole('main').first()).toBeVisible()
    await page.waitForLoadState('networkidle')
    await page.evaluate(() => document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))))
    const row = { screen: name, ...(await measure(page)) }
    rows.push(row)
    await page.screenshot({ path: info.outputPath(`pfi115-screen-${name}-${info.project.name}.png`) })
  }
  writeFileSync(info.outputPath(`pfi115-screens-${info.project.name}.json`), JSON.stringify({ project: info.project.name, facts, rows }, null, 1))
  expect(rows.filter((row) => (row.pageOverflowX as number) > 1).map((row) => `${row.screen}: ${row.pageOverflowX}px`), 'screens that scroll sideways').toEqual([])
  expect(rows.filter((row) => (row.cutOff as string[]).length > 0).map((row) => `${row.screen}: ${(row.cutOff as string[]).join(', ')}`), 'controls outside the window that no sideways scroller holds').toEqual([])
  // Room to read: a screen whose bars leave its scroll region no height at all cannot be read, whatever scrolls (the Ticket detail was
  // like this at 320 x 256 before PFI-115). Two lines are the floor; the real numbers are recorded in the JSON.
  expect(rows.filter((row) => (row.readHeight as number) < 48).map((row) => `${row.screen}: ${row.readHeight} px`), 'screens whose reading region is shorter than two lines (48 CSS px)').toEqual([])
})
