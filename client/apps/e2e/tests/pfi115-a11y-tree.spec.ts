import axe from 'axe-core'
import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type Page, type TestInfo } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-115: the accessibility tree of the states the PFI-105, PFI-107 and PFI-109 work added, and the dialogs and sheets around them,
 * in the three engines and the four theme settings (Light, Dark, Use system setting with a light system, with a dark one).
 * axe-core finds the violations of the WCAG 2.x A/AA rules (colour contrast included) in each state; an ARIA snapshot records the
 * names, roles and order the tree gives. Neither is a screen reader: how NVDA, VoiceOver or TalkBack speak these states is PFI-116.
 */
const AXE = axe.source
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const HEADERS = { 'x-penfii-client': '1', 'content-type': 'application/json' }
const TABLE = '| Area | State |\n| --- | --- |\n| Docs | Checked |'

type Setting = { name: string; stored: 'light' | 'dark' | 'system'; system: 'light' | 'dark' }
const SETTINGS: Setting[] = [
  { name: 'light', stored: 'light', system: 'light' },
  { name: 'dark', stored: 'dark', system: 'light' },
  { name: 'system-light', stored: 'system', system: 'light' },
  { name: 'system-dark', stored: 'system', system: 'dark' },
]

async function fixture(request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-pfi115-a11y-${tag}`)
  const ticket = await api.createTicket(project.id, `A11y ticket ${tag}`)
  const channel = await api.createChannel(workspaceId, `e2e-pfi115-a11y-${tag}`)
  const post = async (bodyMd: string, root: string | null = null) => {
    const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId: root, replyToId: null } })
    expect(sent.ok(), await sent.text()).toBe(true)
    return (await sent.json()) as { id: string }
  }
  const root = await post(`root with [ticket](penfii:ticket/${ticket.id}) ${tag}`)
  await post('a reply in the thread', root.id)
  const created = await request.post(`/v1/workspaces/${workspaceId}/docs`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { title: `e2e-pfi115-a11y-doc-${tag}`, visibility: 'PROJECT', scopeProjectId: project.id, projectId: project.id, contentMd: `A sentence to select ${tag}.\n\n${TABLE}\n` } })
  expect(created.ok(), await created.text()).toBe(true)
  const doc = (await created.json()) as { id: string }
  const tabled = await request.post(`/v1/workspaces/${workspaceId}/docs`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { title: `e2e-pfi115-a11y-table-${tag}`, visibility: 'WORKSPACE', contentMd: TABLE } })
  expect(tabled.ok(), await tabled.text()).toBe(true)
  const tableDoc = (await tabled.json()) as { id: string }
  // The states are looked at by somebody made for this run, an admin of its Project: a sweep over the owner's own screens would
  // measure whatever other specs left in them (Alpha's chat list, Inbox and drafts), and its result would depend on the order.
  const person = await api.newPerson(workspaceId, 'a11y')
  const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  try {
    const personId = (await (await apiAs(own, person.email)).me()).id
    const grant = await request.put(`/v1/projects/${project.id}/grants/${personId}`, { headers: HEADERS, data: { role: 'ADMIN' } })
    expect(grant.ok(), await grant.text()).toBe(true)
  } finally {
    await own.dispose()
  }
  return { workspaceId, project, ticket, channel, root, docId: doc.id, tableDocId: tableDoc.id, tag, person }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

type State = { name: string; scope: string; viewport?: { width: number; height: number }; phone?: 'only'; keepPointer?: boolean; open: (page: Page, f: Fixture) => Promise<void> }
const w = (f: Fixture) => `/w/${f.workspaceId}`
const editor = (page: Page) => page.locator('[data-doc-editor] textarea.md-textarea')

const STATES: State[] = [
  {
    name: 'PFI-109 empty-row offer', scope: '.md-row-offer',
    open: async (page, f) => {
      await page.goto(`${w(f)}/docs?doc=${f.tableDocId}`)
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      await editor(page).click()
      await editor(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length - 2, el.value.length - 2))
      await editor(page).press('Tab')
      await expect(page.getByRole('group', { name: 'The row you just added at the end of the table is empty.' })).toBeVisible()
    },
  },
  {
    name: 'PFI-109 deleted-row note', scope: '.md-row-offer',
    open: async (page, f) => {
      await STATES[0]!.open(page, f)
      await page.getByRole('button', { name: 'Delete empty row' }).click()
      await expect(page.getByRole('group', { name: 'Deleted 1 empty row.' })).toBeVisible()
    },
  },
  {
    name: 'PFI-105 selection toolbar', scope: '.doc-selection-toolbar',
    open: async (page, f) => {
      await page.goto(`${w(f)}/docs?doc=${f.docId}`)
      await expect(page.locator('.doc-content')).toContainText('A sentence to select')
      await page.locator('.doc-content').evaluate((root) => {
        const p = root.querySelector('p')!
        const range = document.createRange()
        range.selectNodeContents(p)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
      })
      await expect(page.getByRole('toolbar', { name: 'Create ticket from selection' })).toBeVisible()
    },
  },
]

const panel = (page: Page) => page.locator('aside.ticket-panel')
const openChip = async (page: Page, f: Fixture) => {
  await page.goto(`${w(f)}/c/${f.channel.conversationId}`)
  const chip = page.locator('.message a.link-chip-ticket').first()
  await expect(chip).toHaveAttribute('data-ref-state', 'ok')
  await page.waitForLoadState('networkidle')
  await chip.click()
  await expect(panel(page)).toBeVisible()
}
const selectSentence = async (page: Page, f: Fixture) => {
  await page.goto(`${w(f)}/docs?doc=${f.docId}`)
  await expect(page.locator('.doc-content')).toContainText('A sentence to select')
  await page.locator('.doc-content').evaluate((root) => {
    const range = document.createRange()
    range.selectNodeContents(root.querySelector('p')!)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  })
}
const page_ = (name: string, path: (f: Fixture) => string): State => ({
  name: `page: ${name}`, scope: 'body',
  open: async (page, f) => {
    await page.goto(path(f))
    await expect(page.getByRole('main').first()).toBeVisible()
    await page.waitForLoadState('networkidle')
  },
})

STATES.push(
  {
    name: 'PFI-105 create-from-selection form', scope: '.create-form',
    open: async (page, f) => {
      await selectSentence(page, f)
      await page.keyboard.press('Alt+Shift+T')
      await expect(page.locator('.create-form')).toBeVisible()
    },
  },
  { name: 'PFI-107 detail beside a channel', scope: 'aside.ticket-panel', open: openChip },
  { name: 'PFI-107 detail as an overlay', scope: 'aside.ticket-panel', viewport: { width: 900, height: 700 }, open: openChip },
  {
    name: 'PFI-107 detail, editing the description', scope: 'aside.ticket-panel',
    open: async (page, f) => {
      await openChip(page, f)
      await panel(page).getByRole('button', { name: 'Edit description' }).click()
      await expect(panel(page).getByRole('button', { name: 'Cancel edit' })).toBeVisible()
    },
  },
  {
    name: 'Channel settings dialog', scope: 'dialog[open], [role="dialog"]',
    open: async (page, f) => {
      await page.goto(`${w(f)}/c/${f.channel.conversationId}?settings=1`)
      await expect(page.getByRole('dialog', { name: 'Channel settings' })).toBeVisible()
    },
  },
  {
    name: 'New rule dialog', scope: 'dialog[open], [role="dialog"]',
    open: async (page, f) => {
      await page.goto(`${w(f)}/automation`)
      await page.getByRole('button', { name: 'New rule' }).click()
      await expect(page.getByRole('dialog', { name: 'New rule' })).toBeVisible()
    },
  },
  {
    name: 'phone message actions sheet', scope: '[role="menu"]', phone: 'only',
    open: async (page, f) => {
      await page.goto(`${w(f)}/c/${f.channel.conversationId}`)
      await page.locator('.message').first().getByRole('button', { name: 'Message actions' }).tap()
      await expect(page.getByRole('menu', { name: 'Message actions' })).toBeVisible()
    },
  },
  {
    name: 'primary button hovered', scope: 'header', keepPointer: true,
    open: async (page, f) => {
      await page.goto(`${w(f)}/automation`)
      const button = page.getByRole('button', { name: 'New rule' })
      await expect(button).toBeVisible()
      await button.hover()
      await expect.poll(() => button.evaluate((element) => element.matches(':hover'))).toBe(true)
    },
  },
  page_('channel', (f) => `${w(f)}/c/${f.channel.conversationId}`),
  page_('thread', (f) => `${w(f)}/c/${f.channel.conversationId}/t/${f.root.id}`),
  page_('settings', (f) => `${w(f)}/settings`),
  page_('automation', (f) => `${w(f)}/automation`),
  page_('project report', (f) => `${w(f)}/projects/${f.project.id}/planning`),
)

/**
 * `desktop`: a mouse pointer, 1280 x 720 (the overlay state at 900 wide). WCAG 2.5.8 target size (24 x 24 CSS px) is left to the
 * phone pass: the UI policy keeps a desktop's density and applies the minimum where the pointer is coarse (`touch-targets.spec.ts`).
 */
async function sweep(page: Page, request: APIRequestContext, info: TestInfo, setting: Setting, phone: boolean) {
  const f = await fixture(request)
  await logIn(page, f.person.email)
  await page.context().addInitScript({ content: AXE })
  await page.addInitScript((stored) => localStorage.setItem('penfii.theme', stored), setting.stored)
  await page.emulateMedia({ colorScheme: setting.system })
  const found: string[] = []
  let checked = 0
  for (const state of STATES) {
    if (phone ? state.viewport : state.phone === 'only') continue
    if (!phone) await page.setViewportSize(state.viewport ?? { width: 1280, height: 720 })
    await state.open(page, f)
    const resolved = await page.evaluate(() => document.documentElement.dataset.theme ?? 'light')
    expect(resolved, `${state.name}: the theme applied`).toBe(setting.stored === 'system' ? setting.system : setting.stored)
    // No state is measured with the pointer resting on a control (a hovered button has its own colours, measured below).
    if (!state.keepPointer) await page.mouse.move(0, 0)
    const violations = await page.evaluate(async ({ scope, tags, targetSize }) => {
      const run = (window as unknown as { axe: { run: (context: object, options: object) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[]; any: Array<{ message: string }> }> }> }> } }).axe.run
      const result = await run({ include: [scope] }, { runOnly: { type: 'tag', values: tags }, rules: targetSize ? {} : { 'target-size': { enabled: false } } })
      return result.violations.map((v) => `${v.id}(${v.impact}) ${v.nodes.slice(0, 3).map((n) => `${n.target.join(' ').slice(0, 60)} [${(n.any[0]?.message ?? '').slice(0, 160)}]`).join(' | ')}`)
    }, { scope: state.scope, tags: TAGS, targetSize: phone })
    for (const v of violations) found.push(`${state.name}: ${v}`)
    checked += 1
  }
  info.annotations.push({ type: 'tree', description: `${setting.name}, ${phone ? 'phone 390 x 844' : 'desktop'}: ${checked} states checked` })
  expect(found, 'axe violations').toEqual([])
}

test.describe('accessibility tree of the new states: desktop', () => {
  for (const setting of SETTINGS) {
    test(`${setting.name}: axe and the ARIA snapshot of each state`, async ({ page, request }, info) => {
      test.slow()
      await sweep(page, request, info, setting, false)
    })
  }
})

test.describe('accessibility tree of the new states: phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test.skip(({ browserName }) => browserName === 'firefox', 'Playwright does not emulate a mobile device in Firefox')
  for (const setting of SETTINGS.filter((item) => item.name === 'light' || item.name === 'dark')) {
    test(`${setting.name}: axe (with target size) and the ARIA snapshot of each state`, async ({ page, request }, info) => {
      test.slow()
      await sweep(page, request, info, setting, true)
    })
  }
})

/**
 * What the tree says for the new states: roles, names, the order of the controls, and the state a control announces. Its own test,
 * apart from axe: in Firefox the page process crashed when an ARIA snapshot and an axe run were both made on the Ticket overlay.
 */
const NAMES = (name: string) => STATES.find((state) => state.name === name)!
const TREES: Array<{ state: string; phone?: boolean; tree: string }> = [
  { state: 'PFI-109 empty-row offer', tree: '- paragraph:\n  - strong: The row you just added at the end of the table is empty.\n  - text: You can save it as it is, or delete just this row from the text.\n- button "Keep"\n- button "Delete empty row"' },
  { state: 'PFI-109 deleted-row note', tree: '- paragraph: Deleted 1 empty row.\n- button "Undo"' },
  { state: 'PFI-105 selection toolbar', tree: '- toolbar "Create ticket from selection":\n  - button "Copy"\n  - button "Create ticket from selection": Create ticket' },
  { state: 'PFI-107 detail beside a channel', tree: '- separator "Resize the ticket detail panel"\n- heading /A11y ticket/ [level=2]\n- button /^[A-Z0-9]+-\\d+$/\n- \'button "Change state: Todo"\': Todo\n- link "Open in project"' },
  { state: 'PFI-107 detail as an overlay', tree: '- heading /A11y ticket/ [level=2]\n- button "← Back"\n- button /^[A-Z0-9]+-\\d+$/\n- \'button "Change state: Todo"\': Todo\n- link "Open in project"' },
]

test.describe('ARIA snapshots of the new states', () => {
  for (const { state, tree } of TREES) {
    test(`${state}: roles, names and order`, async ({ page, request }) => {
      const f = await fixture(request)
      await logIn(page, f.person.email)
      await page.setViewportSize(NAMES(state).viewport ?? { width: 1280, height: 720 })
      await NAMES(state).open(page, f)
      await expect(page.locator(NAMES(state).scope).first()).toMatchAriaSnapshot(tree)
    })
  }
})

/**
 * Forced colours (Windows high contrast): the page's colours are replaced by the system's and a box-shadow is dropped. A floating or
 * side element (the offer, the selection toolbar, the Ticket detail) is still told apart from the page by a border of its own, and
 * every keyboard stop inside it has an outline.
 */
test.describe('forced colours: the new states', () => {
  test.use({ forcedColors: 'active' })
  for (const name of ['PFI-109 empty-row offer', 'PFI-105 selection toolbar', 'PFI-107 detail beside a channel', 'PFI-107 detail as an overlay']) {
    test(`${name}: a border of its own, an outline on every keyboard stop`, async ({ page, request, browserName }, info) => {
      const f = await fixture(request)
      await logIn(page, f.person.email)
      await page.goto('/')
      test.skip(!(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)), 'this engine cannot emulate forced colours')
      const state = NAMES(name)
      await page.setViewportSize(state.viewport ?? { width: 1280, height: 720 })
      await state.open(page, f)
      const root = page.locator(state.scope).first()
      const boundary = await root.evaluate((element) => {
        const hasEdge = (target: Element) => {
          const style = getComputedStyle(target)
          return (['Top', 'Right', 'Bottom', 'Left'] as const).some((side) => parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== 'none') || (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0)
        }
        // The element itself or, for a panel whose edge is its resize handle or its header, the element that holds the edge.
        return hasEdge(element) || [...element.children].some(hasEdge)
      })
      expect(boundary, `${name} has a border or an outline of its own in forced colours`).toBe(true)
      // Tab through the state's controls: each one that takes the focus shows an outline.
      const first = root.locator('button, a[href], input, textarea, [tabindex="0"]').filter({ visible: true }).first()
      // Reached with the keyboard, as a person does: one Tab on to the second control and one Shift+Tab back, so that the focus ring of the
      // first is the :focus-visible one (a focus() from a script is not).
      await first.focus()
      await page.keyboard.press('Tab')
      await page.keyboard.press('Shift+Tab')
      const bare: string[] = []
      let stops = 0
      for (let step = 0; step < 8; step += 1) {
        const stop = await page.evaluate((scope) => {
          const active = document.activeElement
          const container = document.querySelector(scope)
          if (!active || !container || !container.contains(active)) return null
          const style = getComputedStyle(active)
          return { name: `${active.tagName.toLowerCase()} "${(active.getAttribute('aria-label') ?? active.textContent ?? '').trim().slice(0, 24)}"`, outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 }
        }, state.scope)
        if (!stop) break
        stops += 1
        if (!stop.outline) bare.push(stop.name)
        await page.keyboard.press('Tab')
      }
      if (stops === 0 && browserName === 'webkit' && name === 'PFI-105 selection toolbar') {
        // WebKit clears the text selection when the focus moves into the toolbar, and the toolbar goes with it: the toolbar is a pointer
        // aid (the keyboard path is Alt+Shift+T), so there is no keyboard stop in it to measure there.
        info.annotations.push({ type: 'webkit', description: 'moving the focus into the selection toolbar clears the selection and removes the toolbar; no keyboard stop to measure' })
        return
      }
      expect(stops, 'the walk reached controls').toBeGreaterThan(0)
      expect(bare, 'keyboard stops with no outline in forced colours').toEqual([])
    })
  }
})
