import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, call, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-353: the display settings over the screens a person works on. What was found at the ends of the settings, measured.
type Settings = { ui?: string; content?: string; density?: string; theme?: string }

async function settings(page: Page, chosen: Settings) {
  await page.evaluate((values) => {
    for (const [key, value] of Object.entries(values)) {
      const name = key === 'theme' ? 'penfii.theme' : `penfii.display.${key}`
      if (value) localStorage.setItem(name, value)
      else localStorage.removeItem(name)
    }
  }, { ui: '', content: '', density: '', theme: '', ...chosen })
}

async function shot(page: Page, name: string) {
  const root = process.env.E2E_ARTIFACTS_DIR
  if (root) await page.screenshot({ path: join(root, 'pfi353', `${name}.png`) })
}

const height = async (target: Locator) => (await target.first().boundingBox())!.height
/** WCAG contrast of an element's text against its own background. */
const contrast = (target: Locator) => target.evaluate((element) => {
  const light = (color: string) => {
    const [r, g, b] = color.match(/[\d.]+/g)!.slice(0, 3).map((part) => { const c = Number(part) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  const style = getComputedStyle(element)
  const [a, b] = [light(style.color), light(style.backgroundColor)]
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
})

async function seed(request: Parameters<typeof apiAs>[0]) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi353 ${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, '결제 실패 알림을 고객에게 보내는 흐름과 재시도 규칙을 다시 정하고 문서에 남긴다 그리고 더 긴 제목', '본문')
  // Short, so that its reference stands on the line of the words before it.
  const short = await api.createTicket(project.id, '짧은 제목')
  const me = await api.me()
  await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, assigneeId: me.id })
  const doc = await api.createDoc(workspaceId, `e2e-pfi353 ${'아주 긴 문서 제목 '.repeat(12)}`)
  await call(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: doc.revisionNo, title: `e2e-pfi353 ${'아주 긴 문서 제목 '.repeat(12)}`.trim(), contentMd: `관련 티켓: [#](penfii:ticket/${short.id}) 끝\n\n긴 제목의 참조: [긴](penfii:ticket/${ticket.id})` })
  const base = `/w/${workspaceId}`
  return { api, base, workspaceId, ticket, short, doc, work: `${base}/projects/${project.id}/work`, project }
}

test('a mouse has 24px to press with small text and compact rows, and very large text cuts no tool', async ({ page, request }) => {
  const { base, work, ticket, short, doc } = await seed(request)
  await page.setViewportSize({ width: 1440, height: 900 })
  await logIn(page, accountA.email)
  await settings(page, { ui: 'small', density: 'compact' })
  await page.goto(`${work}?layout=table&panel=ticket:${ticket.id}`)
  const chips = page.getByRole('complementary', { name: 'Ticket detail' }).locator('.section-chips button')
  for (const target of [chips, page.locator('.work-table .table-open'), page.locator('.work-table .table-sort'), page.locator('.work-table .state-trigger')]) {
    await expect(target.first()).toBeVisible()
    expect(await height(target)).toBeGreaterThanOrEqual(24)
  }
  await page.goto(`${base}/my-work`)
  await expect(page.locator('.tree-heading-link').first()).toBeVisible()
  expect(await height(page.locator('.tree-heading-link'))).toBeGreaterThanOrEqual(24)

  await settings(page, { ui: 'xlarge', density: 'compact' })
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(work)
    const tools = page.locator('.view-bar-line button, .view-bar-line select, .view-bar-line input, .board-toolbar button')
    await expect(tools.first()).toBeVisible()
    const outside = await tools.evaluateAll((elements, limit) => elements.filter((element) => {
      const box = element.getBoundingClientRect()
      return box.width > 1 && (box.left < 0 || box.right > limit + 0.5)
    }).map((element) => element.textContent), width)
    expect(outside).toEqual([])
    expect(await page.locator('.workflow-trigger-label').evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await shot(page, `board-xlarge-${String(width)}`)
    // The search field has room for its hint.
    expect((await page.getByRole('searchbox').first().boundingBox())!.width).toBeGreaterThanOrEqual(width === 390 ? 250 : 300)
  }

  // At the default the tools are one line, level with the workflow button; in the Table the two quiet buttons stand together.
  await page.setViewportSize({ width: 1440, height: 900 })
  await settings(page, {})
  await page.goto(`${work}?layout=table`)
  const middle = async (target: Locator) => { const box = (await target.boundingBox())!; return box.y + box.height / 2 }
  expect(Math.abs(await middle(page.locator('.view-bar-fixed .workflow-trigger')) - await middle(page.getByRole('searchbox').first()))).toBeLessThanOrEqual(2)
  const toolbar = page.locator('.board-toolbar')
  const wide = (await toolbar.getByRole('button', { name: 'Full screen' }).boundingBox())!
  const archived = (await toolbar.getByRole('button', { name: 'Archived tickets' }).boundingBox())!
  expect(wide.x - (archived.x + archived.width)).toBeLessThanOrEqual(40)
  await shot(page, 'table-default-1440')

  // A very long title in the Doc tree takes two lines, and a reference in a line of text stands on it.
  await page.goto(`${base}/docs?doc=${doc.id}`)
  const title = page.locator(`#doc-row-${doc.id} .doc-tree-name`)
  await expect(title).toBeVisible()
  expect(await height(title)).toBeLessThanOrEqual(await title.evaluate((element) => 2 * parseFloat(getComputedStyle(element).lineHeight) + 1))
  const label = page.locator('.md-body .link-chip-label').first()
  await expect(label).toContainText(short.key)
  const off = await page.locator('.md-body p').first().evaluate((paragraph) => {
    const text = paragraph.firstChild!
    const range = document.createRange()
    range.selectNodeContents(text)
    const before = range.getBoundingClientRect()
    const name = document.createRange()
    name.selectNodeContents(paragraph.querySelector('.link-chip-label')!)
    return Math.abs(name.getBoundingClientRect().bottom - before.bottom)
  })
  expect(off).toBeLessThanOrEqual(2)
  // A long name wraps inside its chip: nothing of it reaches past the line it is in.
  const long = page.locator('.md-body .link-chip', { hasText: ticket.key })
  await expect(long).toBeVisible()
  expect(await long.evaluate((chip) => Math.max(chip.scrollWidth - chip.clientWidth, chip.getBoundingClientRect().right - chip.closest('p')!.getBoundingClientRect().right))).toBeLessThanOrEqual(1)
  await shot(page, 'doc-1440')
})

test('the chosen theme stays readable under the pointer, and the chosen part of a switch is seen in the dark', async ({ page, request }) => {
  const { base, work } = await seed(request)
  await page.setViewportSize({ width: 1440, height: 900 })
  await logIn(page, accountA.email)
  await page.goto(`${base}/settings/appearance`)
  const light = page.getByRole('button', { name: 'Light', exact: true })
  await light.click()
  await light.hover()
  await expect.poll(() => contrast(light)).toBeGreaterThanOrEqual(4.5)
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  const brightness = (target: Locator) => target.evaluate((element) => getComputedStyle(element).backgroundColor.match(/\d+/g)!.slice(0, 3).reduce((sum, part) => sum + Number(part), 0))
  const chosen = page.locator('.segments-row .segment:has(input:checked)').first()
  expect(await brightness(chosen)).toBeGreaterThan(await brightness(page.locator('.segments-row').first()))
  await shot(page, 'settings-dark-1440')
  await page.goto(work)
  expect(await brightness(page.locator('.view-layout.on'))).toBeGreaterThan(await brightness(page.locator('.view-layouts')))
  await page.getByRole('button', { name: 'Table', exact: true }).focus()
  await settings(page, {})
})

test('a phone row of the Table keeps the order buttons beside its details, and the Ticket chips are 44px', async ({ browser, request, watchPage }) => {
  const { work, ticket } = await seed(request)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  watchPage(page)
  await logIn(page, accountA.email)
  await page.goto(`${work}?layout=table`)
  const row = page.locator('.list-row', { hasText: ticket.key })
  await expect(row.locator('.list-row-top')).toBeVisible()
  await shot(page, 'table-390')
  const top = (await row.locator('.list-row-top').boundingBox())!
  const meta = (await row.locator('.list-row-meta').boundingBox())!
  expect(top.y).toBeLessThan(meta.y + meta.height)
  // The row's small buttons stay the 40px they were.
  expect(top.height).toBeGreaterThanOrEqual(40)
  await page.goto(`${work}?panel=ticket:${ticket.id}`)
  const chips = page.locator('.ticket-panel .section-chips button')
  await expect(chips.first()).toBeVisible()
  expect(await height(chips)).toBeGreaterThanOrEqual(44)
  await context.close()
})

// The three conditions the ticket names beyond the five combinations: very large text on a 200 % zoomed screen, a browser font of 24px
// on a phone, and the reader's own text spacing (WCAG 1.4.12), over the Ticket, a Doc and a chat.
const SPACING = '* { line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important } p { margin-bottom: 2em !important }'

const CONDITIONS = [
  { name: 'zoom200', title: 'a zoomed screen and wider text spacing lose', width: 720, height: 450, font: 16, ui: 'xlarge', css: '' },
  { name: 'spacing', title: 'a zoomed screen and wider text spacing lose', width: 1440, height: 900, font: 16, ui: '', css: SPACING },
  { name: 'font24', title: 'a large browser font loses', width: 390, height: 844, font: 24, ui: 'xlarge', css: '' },
]
for (const title of new Set(CONDITIONS.map((condition) => condition.title))) test(`${title} no control and no text`, async ({ page, request, browserName }) => {
  const conditions = CONDITIONS.filter((condition) => condition.title === title)
  const browserFont = conditions.some((condition) => condition.font !== 16)
  test.skip(browserFont && browserName !== 'chromium', 'a browser font size is set through a Chromium DevTools command')
  test.setTimeout(120_000)
  const { api, base, workspaceId, ticket, doc, work } = await seed(request)
  const channel = await api.createChannel(workspaceId, `e2e-disp-${randomUUID().slice(0, 6)}`)
  await api.sendMessage(channel.conversationId, '결제 실패 알림을 고객에게 보내는 흐름을 다시 확인해 주세요. Please check the retry rule too.')
  await logIn(page, accountA.email)
  const screens = [`${work}?panel=ticket:${ticket.id}`, `${base}/docs?doc=${doc.id}`, `${base}/c/${channel.conversationId}`]
  const faults = () => page.evaluate(() => {
    const found: string[] = []
    if (document.documentElement.scrollWidth > innerWidth) found.push(`sideways ${String(document.documentElement.scrollWidth)}`)
    for (const element of document.querySelectorAll<HTMLElement>('button, a[href], select, input, h1, h2, h3, p')) {
      const box = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      if (box.width <= 1 || box.height <= 1 || style.visibility === 'hidden') continue
      // Text a fixed box cuts off with neither a scroll, an ellipsis, nor its whole in a tooltip.
      const cut = element.tagName !== 'INPUT' && element.tagName !== 'SELECT' && style.overflowY === 'hidden' && style.webkitLineClamp === 'none' && element.scrollHeight > element.clientHeight + 2
      if (cut && !element.closest('[title]')) found.push(`cut ${element.tagName} ${element.className} ${element.textContent!.slice(0, 30)}`)
    }
    return found
  })
  const session = browserFont ? await page.context().newCDPSession(page) : null
  for (const condition of conditions) {
    await page.setViewportSize({ width: condition.width, height: condition.height })
    await session?.send('Page.enable')
    await session?.send('Page.setFontSizes', { fontSizes: { standard: condition.font, fixed: condition.font } })
    await settings(page, { ui: condition.ui })
    for (const [index, url] of screens.entries()) {
      await page.goto(url)
      await expect(page.getByText(index === 2 ? 'retry rule' : index === 1 ? '끝' : '본문').first()).toBeAttached()
      if (condition.css) await page.addStyleTag({ content: condition.css })
      await shot(page, `${condition.name}-${String(index)}`)
      expect(await faults(), `${condition.name} ${url}`).toEqual([])
    }
  }
  await settings(page, {})
})
