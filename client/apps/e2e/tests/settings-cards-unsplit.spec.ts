import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// Settings cards lay out in CSS columns. WebKit ignores `break-inside: avoid` on a grid container, so a card that is a
// grid could be cut across two columns in Safari. This measures, in each engine, that every card of a multi-column
// settings page stays in one column, at desktop and tablet widths.
// Where the columns break depends on the card heights, which depend on the width: sweep the desktop and tablet range
// (the named stops are the usual screens) so that one width is likely to put a break inside a card.
const stops: Array<{ name: string; width: number; height: number; columns: number }> = []
for (let width = 1920; width >= 768; width -= 80) {
  const name = width === 1920 ? 'wide desktop' : width === 1440 ? 'desktop' : width === 1024 ? 'tablet landscape' : width === 768 ? 'tablet portrait' : `${width} px`
  stops.push({ name, width, height: width > 1000 ? 900 : 1024, columns: width === 1920 ? 2 : 1 })
}
stops.push({ name: 'tablet landscape', width: 1024, height: 768, columns: 1 })
const tag = () => `e2e-cards-${randomUUID().slice(0, 6)}`

type Measure = { containers: number; cards: number; columnLefts: number[]; split: string[]; topSpread: number }

// Inside the page: every element laid out in columns, its cards (a `section` that is its child or its grandchild, since
// the frozen group wraps some of them), and whether a card is one box whose content does not leave the card's column.
function measureCards(): Measure {
  const columned = [...document.querySelectorAll<HTMLElement>('*')].filter((element) => {
    const style = getComputedStyle(element)
    return style.columnCount !== 'auto' || style.columnWidth !== 'auto'
  })
  const result: Measure = { containers: columned.length, cards: 0, columnLefts: [], split: [], topSpread: 0 }
  const lefts = new Map<number, number>()
  for (const container of columned) {
    const cards = [...container.querySelectorAll<HTMLElement>('section')].filter((section) => {
      const parent = section.parentElement
      return parent === container || parent?.parentElement === container
    })
    for (const card of cards) {
      const box = card.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      result.cards += 1
      const left = Math.round(box.left)
      lefts.set(left, Math.min(lefts.get(left) ?? Infinity, box.top))
      const name = card.querySelector('h2, h3')?.textContent?.trim() ?? card.className
      // One box, not one fragment per column.
      const pieces = card.getClientRects().length
      // The card's own width is its column's width; its content must start inside that width.
      const columnEnd = box.left + card.offsetWidth
      const leaving = [...card.querySelectorAll<HTMLElement>('*')].filter((child) => {
        const rect = child.getBoundingClientRect()
        return (rect.width > 0 || rect.height > 0) && rect.left >= columnEnd - 1
      })
      if (pieces !== 1 || leaving.length > 0) result.split.push(`${name} (${pieces} boxes, ${leaving.length} parts in the next column)`)
    }
  }
  result.columnLefts = [...lefts.keys()].sort((a, b) => a - b)
  // The first card of every column starts at the same height (WebKit used to push a grid card down by its margin).
  const tops = [...lefts.values()]
  result.topSpread = tops.length > 1 ? Math.max(...tops) - Math.min(...tops) : 0
  return result
}

async function measure(page: Page): Promise<Measure> {
  // Fonts and the cards' own data change their height, which moves the column breaks: measure after both are in.
  await page.evaluate(() => document.fonts.ready)
  return page.evaluate(measureCards)
}

test('every Project settings card stays in one column, at desktop and tablet widths', async ({ page }) => {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `${tag()} project`)
  // Labels of different lengths, so that the cards differ in height and the columns have something to balance.
  for (let index = 0; index < 9; index++) {
    const response = await page.request.post(`/v1/projects/${project.id}/labels`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { name: `e2e label ${index} ${'abc '.repeat(index)}`.trim() },
    })
    expect(response.status(), await response.text()).toBeLessThan(300)
  }
  await page.setViewportSize({ width: stops[0].width, height: stops[0].height })
  await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
  const cards = page.locator('.project-settings section')
  await expect(page.locator('.project-settings').getByRole('heading', { name: 'Permissions' }).first()).toBeVisible()
  await expect(page.locator('.project-settings [role="status"]', { hasText: /^Loading/ })).toHaveCount(0)
  expect(await cards.count(), 'the page shows its cards').toBeGreaterThan(4)

  for (const { name, width, height, columns } of stops) {
    await page.setViewportSize({ width, height })
    // The page keeps its own sizes, so wait until the columns have settled.
    let last: Measure | undefined
    try {
      await expect.poll(async () => (last = await measure(page)).columnLefts.length, { message: `${name}: the cards are laid out in columns` }).toBeGreaterThanOrEqual(columns)
    } catch (error) {
      throw new Error(`${name}: ${JSON.stringify(last)}`, { cause: error })
    }
    const found = await measure(page)
    expect(found.containers, `${name}: the cards are laid out in columns`).toBeGreaterThan(0)
    expect(found.cards, `${name}: the cards are laid out`).toBeGreaterThan(4)
    expect(found.split, `${name}: cards cut across columns`).toEqual([])
    expect(found.topSpread, `${name}: the first cards of the columns start at the same height`).toBeLessThanOrEqual(2)
  }
})

test('no card of a Workspace or account settings page is cut across columns', async ({ page }) => {
  await logIn(page, accountA.email)
  const workspaceId = await new Api(page.request).workspaceId()
  await page.setViewportSize({ width: 1920, height: 1000 })
  const pages = ['?screen=profile', '/account', '/notifications', '/appearance', '/apps', '/admin', '/admin/members',
    '/admin/teams', '/admin/invitations', '/admin/recovery', '/admin/integrations', '/admin/audit', '/admin/ticketFields']
  for (const path of pages) {
    await page.goto(`/w/${workspaceId}/settings${path}`)
    await expect(page.locator('.settings-modal-page .page-scroll')).toBeVisible()
    await expect(page.locator('.settings-modal-page [role="status"]', { hasText: /^Loading/ })).toHaveCount(0)
    for (const { name, width, height } of stops.filter((stop) => [1920, 1440, 1024, 768].includes(stop.width))) {
      await page.setViewportSize({ width, height })
      const found = await measure(page)
      expect(found.split, `/settings${path} at ${name}: cards cut across columns`).toEqual([])
    }
  }
})

// UI-1 C-9: the Save row of a long settings form stays at the bottom edge; a field that takes the focus must not be under it.
test('a focused field of a settings page is never under the sticky Save row', async ({ page }) => {
  await logIn(page, accountA.email)
  const workspaceId = await new Api(page.request).workspaceId()
  // 1440×900 at 200% zoom.
  await page.setViewportSize({ width: 720, height: 450 })
  for (const path of ['/account', '/notifications']) {
    await page.goto(`/w/${workspaceId}/settings${path}`)
    const row = page.locator('.settings-actions').first()
    await expect(row).toBeVisible()
    await expect(page.locator('[role="status"]', { hasText: /^Loading/ })).toHaveCount(0)
    const covered = await row.evaluate((bar) => {
      const fields = [...bar.closest('form, section, div')!.parentElement!.querySelectorAll<HTMLElement>('input, select, textarea')]
        .filter((field) => !bar.contains(field) && field.offsetParent !== null)
      const found: string[] = []
      for (const field of fields) {
        // Scrolled so that the field's lower edge is the region's: where the Save row lies over it.
        field.scrollIntoView({ block: 'end' })
        field.blur()
        field.focus()
        const box = field.getBoundingClientRect()
        const over = bar.getBoundingClientRect()
        if (box.bottom > over.top + 1 && box.top < over.bottom - 1) found.push(field.getAttribute('name') ?? field.getAttribute('type') ?? field.tagName)
      }
      return { count: fields.length, found }
    })
    expect(covered.count, `${path}: fields looked at`).toBeGreaterThan(0)
    expect(covered.found, `${path}: fields under the Save row`).toEqual([])
  }
})

// UI-1 C-2: eight columns in a settings card. At 1440 every action is in view and a date takes two lines at most.
test('the invitations table fits its card on a desktop, in both languages', async ({ page }) => {
  await logIn(page, accountA.email)
  const workspaceId = await new Api(page.request).workspaceId()
  const invited = await page.request.post(`/v1/workspaces/${workspaceId}/invitations`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { email: `${tag()}-somebody@penfii.test`, role: 'MEMBER' },
  })
  expect(invited.status(), await invited.text()).toBeLessThan(300)
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const locale of ['en-US', 'ko-KR']) {
    await page.goto(`/w/${workspaceId}/settings/admin/invitations`)
    await page.evaluate((chosen) => localStorage.setItem('penfii.locale', chosen), locale)
    await page.reload()
    const table = page.locator('.invitations-table')
    await expect(table.locator('tbody tr').first()).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    const found = await table.evaluate((element) => ({
      beyond: element.scrollWidth - element.parentElement!.clientWidth,
      // Lines of the expiry: its text's height over one line's.
      lines: Math.max(...[...element.querySelectorAll<HTMLElement>('tbody tr td:nth-child(5)')].map((cell) => {
        const range = document.createRange()
        range.selectNodeContents(cell)
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size
      })),
    }))
    expect(found.beyond, `${locale}: the table is wider than its card`).toBeLessThanOrEqual(0)
    expect(found.lines, `${locale}: lines of the expiry`).toBeLessThanOrEqual(2)
  }
})

// UI-1 C-11, C-12, C-13: what a browser draws when no rule says otherwise.
test('settings groups, checkboxes and the Team role box are drawn as the rest of the page', async ({ page }) => {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const me = await api.me()
  const made = await page.request.post(`/v1/workspaces/${workspaceId}/teams`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { name: `${tag()} team`, members: [{ userId: me.id, role: 'MANAGER' }] },
  })
  expect(made.status(), await made.text()).toBeLessThan(300)
  const team = ((await made.json()) as { id: string }).id

  await page.goto(`/w/${workspaceId}/settings/admin/ticketFields`)
  const group = page.locator('.settings-modal-page fieldset').first()
  await expect(group).toBeVisible()
  expect.soft(await group.evaluate((element) => getComputedStyle(element).borderTopStyle), 'the browser’s own groove border').toBe('solid')

  // UI-3 R-3: a group with a border has room inside it; the choices of Display have neither.
  await page.goto(`/w/${workspaceId}/settings/appearance`)
  const choices = page.locator('.settings-modal-page .chat-choice')
  await expect(choices).toHaveCount(2)
  for (const group of await choices.all()) {
    const drawn = await group.evaluate((element) => [getComputedStyle(element).borderTopWidth, getComputedStyle(element).paddingBottom])
    expect.soft(drawn[0] === '0px' || parseFloat(drawn[1]!) >= 8, `a border on the words: ${drawn.join(' ')}`).toBe(true)
  }

  await page.goto(`/w/${workspaceId}/settings/admin/integrations`)
  const box = page.getByRole('checkbox', { name: 'Allow MCP' })
  await expect(box).toBeVisible()
  const gap = await box.evaluate((input) => {
    const text = document.createRange()
    text.selectNodeContents(input.parentElement!)
    text.setStartAfter(input)
    return text.getBoundingClientRect().left - input.getBoundingClientRect().right
  })
  expect.soft(gap, 'room between a checkbox and its label').toBeGreaterThanOrEqual(6)

  await page.goto(`/w/${workspaceId}/settings/admin/teams`)
  await page.locator('.settings-modal-page select').first().selectOption(team)
  const role = page.locator('.team-roster tbody select').first()
  await expect(role).toBeVisible()
  const cut = await role.evaluate((element) => {
    const select = element as HTMLSelectElement
    const style = getComputedStyle(select)
    const draw = document.createElement('canvas').getContext('2d')!
    draw.font = style.font
    const text = Math.max(...[...select.options].map((option) => draw.measureText(option.text).width))
    return text - (select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight))
  })
  expect.soft(cut, 'the longest role is cut off by this many pixels').toBeLessThanOrEqual(0)
})
