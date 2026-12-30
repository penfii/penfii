import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-115, WCAG 1.4.4: text sized in px does not follow the browser's text size. At 200 % text the listed text must really be at least
 * twice as large as at the default, and no control may clip its own text or be covered.
 *
 * Firefox runs with its real "default font size" preference at twice the default (32 px). Chromium and WebKit cannot be started with a text size,
 * so there a stylesheet of the test's own sets the root font size to 200 % (a SUBSTITUTE for the preference; the page's rem units follow it the same
 * way, and the app's own setting of `html`'s inline style (PFI-352) leaves it alone). In every engine the
 * reference is the same page at a root font size of 16 px, so "twice as large" is measured on the same element, not assumed.
 */
test.use({ launchOptions: { firefoxUserPrefs: { 'font.size.variable.x-western': 32, 'font.minimum-size.x-western': 0 } } })

type Measure = { found: number; sizes: Record<string, number> }
const TEXTS: Record<string, string[]> = {
  board: ['.ticket-card-title', '.create-ticket', '.board-column-title', '.project-tabs a', 'main p, main strong'],
  channel: ['.md-textarea', '.composer-send', '.message-body, .message p', '.tree-link'],
  docs: ['.doc-tree-open', 'main h1, main h2', 'main p, main li'],
  generic: ['main h1, main h2, main h3', 'main p, main li, main td, main strong, main label', 'main button, main a.btn, main .btn'],
  settings: ['main h1, main h2', 'main p, main label', 'main button, main a.btn, main label.btn'],
}
const sizesOf = (page: Page, selectors: string[]) => page.evaluate((list) => {
  const out: Record<string, number> = {}
  for (const selector of list) {
    const element = [...document.querySelectorAll(selector)].find((candidate) => { const box = candidate.getBoundingClientRect(); return box.width > 0 && box.height > 0 })
    if (element) out[selector] = parseFloat(getComputedStyle(element).fontSize)
  }
  return out
}, selectors)
const measure = async (page: Page, selectors: string[]): Promise<Measure> => { const sizes = await sizesOf(page, selectors); return { found: Object.keys(sizes).length, sizes } }

/**
 * A control may sit in a row that scrolls sideways (a toolbar): then it is reachable by scrolling and is not "sticking out". What may not happen is
 * that its own text is clipped, or that a control that is in view is covered by another element.
 */
const clipped = (page: Page) => page.evaluate(() => {
  const problems: string[] = []
  const covered = (element: Element, x: number, y: number) => { const top = document.elementFromPoint(x, y); return top !== null && (top === element || element.contains(top)) }
  const scrollsSideways = (element: Element) => { for (let parent = element.parentElement; parent; parent = parent.parentElement) { const x = getComputedStyle(parent).overflowX; if ((x === 'auto' || x === 'scroll') && parent.scrollWidth > parent.clientWidth) return true } return false }
  const visibleInside = (element: Element) => {
    const box = element.getBoundingClientRect()
    let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const rect = parent.getBoundingClientRect()
      left = Math.max(left, rect.left); top = Math.max(top, rect.top); right = Math.min(right, rect.right); bottom = Math.min(bottom, rect.bottom)
    }
    return box.left >= left - 1 && box.right <= right + 1 && box.top >= top - 1 && box.bottom <= bottom + 1
  }
  for (const element of document.querySelectorAll('button, a.btn, [role="button"], [role="tab"], select, input:not([type=hidden]):not([type=checkbox]):not([type=radio])')) {
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0 || getComputedStyle(element).visibility === 'hidden') continue
    const name = `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join('')} "${(element.textContent ?? '').trim().slice(0, 24)}"`
    // A label that ends in an ellipsis is cut on purpose (a long title in a narrow column), at the default size too.
    const ellipsis = [element, ...element.querySelectorAll('*')].some((part) => getComputedStyle(part).textOverflow === 'ellipsis')
    if (element.scrollWidth > element.clientWidth + 1 && !ellipsis && !element.matches('input, select')) problems.push(`${name}: text is wider than the control (${String(element.scrollWidth)} > ${String(element.clientWidth)})`)
    // The line box of a glyph button (a lone "+") is about 0.2 em shorter than the font's own height, so that much is not clipping.
    if (element.scrollHeight > element.clientHeight + 0.2 * parseFloat(getComputedStyle(element).fontSize) && !element.matches('input, select, textarea')) problems.push(`${name}: text is taller than the control (${String(element.scrollHeight)} > ${String(element.clientHeight)})`)
    if ((box.right > window.innerWidth + 1 || box.left < -1) && !scrollsSideways(element)) { problems.push(`${name}: sticks out of the window (${String(Math.round(box.left))}..${String(Math.round(box.right))} of ${String(window.innerWidth)})`); continue }
    // Not covered "by mistake": behind an open dialog, or shown only on hover or focus (the message toolbar, a skip link).
    const modal = document.querySelector('dialog[open], [aria-modal="true"]')
    const hiddenUntilUsed = (modal !== null && !modal.contains(element)) || element.matches('.skip-link') || [...document.querySelectorAll('.hover-actions')].some((bar) => bar.contains(element) && getComputedStyle(bar).opacity === '0')
    // Cut off by an ancestor that clips and does not scroll (overflow hidden/clip), or by a neighbour that is drawn over it (the Ticket panel).
    for (let parent = element.parentElement; parent && !hiddenUntilUsed; parent = parent.parentElement) {
      const x = getComputedStyle(parent).overflowX
      if ((x === 'auto' || x === 'scroll') && parent.scrollWidth > parent.clientWidth) break // reachable by scrolling that row
      if (x !== 'hidden' && x !== 'clip') continue
      const rect = parent.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) break // an ancestor with no size hides its content on purpose (a closed row menu)
      if (box.right > rect.right + 1 || box.left < rect.left - 1) { problems.push(`${name}: cut off by ${parent.tagName.toLowerCase()}${[...parent.classList].slice(0, 2).map((c) => `.${c}`).join('')} (${String(Math.round(box.left))}..${String(Math.round(box.right))} in ${String(Math.round(rect.left))}..${String(Math.round(rect.right))})`); break }
    }
    if (!hiddenUntilUsed && visibleInside(element) && !covered(element, box.left + 3, box.top + box.height / 2) && !covered(element, box.right - 3, box.top + box.height / 2)) problems.push(`${name}: covered by another element`)
  }
  return problems
})

test('at 200 % text the main text of each screen is twice as large and no control clips or is covered', async ({ page, request, browserName }, info) => {
  test.slow()
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi115-scale-${randomUUID().slice(0, 5)}`)
  const ticket = await api.createTicket(project.id, 'A Ticket at 200 % text with a title that is long enough to wrap in the card')
  const channel = await api.createChannel(workspaceId, `e2e-pfi115-scale-${randomUUID().slice(0, 5)}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, data: { bodyMd: 'a message to read', threadRootId: null, replyToId: null } })
  expect(sent.ok()).toBe(true)
  const doc = await request.post(`/v1/workspaces/${workspaceId}/docs`, { headers: { 'x-penfii-client': '1', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, data: { title: `e2e-pfi115-scale-doc-${randomUUID().slice(0, 5)}`, visibility: 'WORKSPACE', contentMd: '# Heading\n\nA paragraph.\n\n- one\n- two\n' } })
  const docId = ((await doc.json()) as { id: string }).id
  // A constructed sheet: the page's policy does not judge it, and the app does not own it.
  if (browserName !== 'firefox') await page.addInitScript(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync('html { font-size: 200% }')
    document.adoptedStyleSheets = [sheet]
  })
  await logIn(page, accountA.email)
  const w = `/w/${workspaceId}`
  const p = `${w}/projects/${project.id}`
  const screens: Array<[string, string, string]> = [
    ['board', 'board', `${p}/work?layout=board`],
    ['board with the Ticket panel', 'board', `${p}/work?layout=board&panel=ticket:${ticket.id}`],
    ['channel', 'channel', `${w}/c/${channel.conversationId}`],
    ['docs', 'docs', `${w}/docs?doc=${docId}`],
    ['settings', 'settings', `${w}/settings`],
    ['home', 'generic', w],
    ['inbox', 'generic', `${w}/inbox`],
    ['work list', 'generic', `${p}/work?layout=list`],
    ['work table', 'generic', `${p}/work?layout=table`],
    ['project overview', 'generic', p],
    ['planning', 'generic', `${p}/planning`],
    ['timeline', 'generic', `${p}/timeline`],
    ['projects', 'generic', `${w}/projects`],
    ['teams', 'generic', `${w}/teams`],
    ['search', 'generic', `${w}/search`],
    ['automation', 'generic', `${w}/automation`],
    ['editing a Doc', 'docs', `${w}/docs?doc=${docId}&edit=1`],
    ['channel with a Ticket chip panel', 'channel', `${w}/c/${channel.conversationId}?panel=ticket:${ticket.id}`],
  ]
  const lines: string[] = []
  const real = browserName === 'firefox'
  for (const [name, group, path] of screens) {
    // Scaled: Firefox's real preference, or the substitute root size in place before the page's own scripts run (so what the page computes from its text size, such as the row height of the Timeline, sees it).
    await page.goto(path)
    await expect(page.getByRole('main').first()).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize)), `${name}: the root font size is 200 %`).toBe(32)
    await page.waitForFunction(() => document.fonts.status === 'loaded')
    const scaled = await measure(page, TEXTS[group])
    expect.soft(await clipped(page), `${name}: controls that clip their text or are covered`).toEqual([])
    await page.screenshot({ path: info.outputPath(`scale-${name.replace(/ /g, '-')}.png`) })
    // Reference: the same page with the root font size back at 16 px (set by hand in every engine).
    await page.evaluate(() => { document.documentElement.style.fontSize = '16px' })
    const reference = await measure(page, TEXTS[group])
    expect(reference.found, `${name}: the elements were found`).toBeGreaterThanOrEqual(2)
    for (const [selector, size] of Object.entries(reference.sizes)) {
      const now = scaled.sizes[selector]
      lines.push(`${name} ${selector}: ${String(size)} -> ${String(now)}`)
      expect.soft(now, `${name}: ${selector} is at least twice the default size (${String(size)} px)`).toBeGreaterThanOrEqual(size * 2 - 0.01)
    }
  }
  info.annotations.push({ type: 'text-size', description: `${real ? 'real Firefox 200 % default font size' : 'SUBSTITUTE: a stylesheet rule for html at 200 %'}: ${lines.join('; ')}` })
})
