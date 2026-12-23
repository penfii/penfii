import { randomUUID } from 'node:crypto'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, type Api } from '../support/api'
import { expect, test } from '../support/test'

// PFI-226 item 3: forced colours (Windows high contrast) on the chat action bar, the thread panel, the sidebar, graph text
// and the trash/archive screen. Chromium replaces the page's colours with the system's, so there every text, icon and SVG
// label must be in a system colour and differ from what is behind it. WebKit emulates only the media query and keeps the
// authored colours (the test says so in its annotations): there the `forced-colors` rules are checked through the focus
// outlines, and nothing is claimed about colours. A screenshot of each surface is attached. This is emulation: real Windows
// contrast themes stay a manual check (PFI-199). Left behind: `e2e-fc-*` Projects and channels.

test.use({ forcedColors: 'active' })

const HEADERS = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })

/** Whether this engine replaces colours (not only answers the media query). */
const forcesColours = (page: Page) => page.evaluate(() => {
  const probe = document.body.appendChild(document.createElement('div'))
  probe.style.color = 'rgb(1, 2, 3)'
  const forced = getComputedStyle(probe).color !== 'rgb(1, 2, 3)'
  probe.remove()
  return forced
})

/** Every visible text, icon and SVG label in `root` whose colour is not the system's, or is the colour behind it. */
const unreadable = (root: Locator) => root.evaluate((container) => {
  const probe = document.body.appendChild(document.createElement('div'))
  probe.style.setProperty('forced-color-adjust', 'none')
  const resolve = (name: string) => { probe.style.color = name; return getComputedStyle(probe).color }
  const system = new Set(['CanvasText', 'Canvas', 'LinkText', 'VisitedText', 'ActiveText', 'ButtonText', 'ButtonFace', 'ButtonBorder', 'Field', 'FieldText', 'GrayText', 'Highlight', 'HighlightText', 'Mark', 'MarkText', 'SelectedItem', 'SelectedItemText'].map(resolve))
  const canvas = resolve('Canvas')
  probe.remove()
  const clear = (colour: string) => colour === 'transparent' || /^rgba\(.*, 0\)$/.test(colour)
  const behind = (element: Element): string => {
    if (element instanceof SVGTextElement) {
      const box = element.previousElementSibling
      if (box instanceof SVGRectElement) return getComputedStyle(box).fill
    }
    for (let at: Element | null = element; at; at = at.parentElement) {
      const colour = getComputedStyle(at).backgroundColor
      if (!clear(colour)) return colour
    }
    return canvas
  }
  const found: string[] = []
  let checked = 0
  for (const element of [container, ...container.querySelectorAll('*')]) {
    const text = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? '').join('').trim()
    const icon = element instanceof SVGSVGElement && element.closest('button, a') !== null && !element.querySelector('text')
    if ((!text && !icon) || element instanceof SVGTitleElement) continue
    const style = getComputedStyle(element)
    const box = element.getBoundingClientRect()
    if (style.visibility !== 'visible' || box.width <= 1 || box.height <= 1) continue
    const colour = element instanceof SVGTextElement ? style.fill : style.color
    const back = behind(element)
    checked += 1
    if (!system.has(colour) || colour === back) found.push(`${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''} "${text.slice(0, 24)}" ${colour} on ${back}`)
  }
  return { checked, found }
})

/** Tabs from the first control of `root` while the focus stays inside: each stop shows an outline, not only a box-shadow. */
async function outlinedStops(page: Page, root: Locator, key = 'Tab') {
  // Not an unselected tab (tabindex -1): Shift+Tab does not come back to it.
  const first = key === 'ArrowRight' ? root.locator('[data-bar-item][tabindex="0"]').first() : root.locator(':is(button, a[href], input, textarea, [tabindex="0"]):not([tabindex="-1"])').filter({ visible: true }).first()
  await first.focus()
  // One step on and back, so that the ring of the first is the keyboard's (:focus-visible), which a focus() from a script is not.
  await page.keyboard.press(key === 'Tab' ? 'Tab' : 'ArrowRight')
  await page.keyboard.press(key === 'Tab' ? 'Shift+Tab' : 'ArrowLeft')
  const bare: string[] = []
  let stops = 0
  for (; stops < 8; stops += 1) {
    const stop = await root.evaluate((container) => {
      const active = document.activeElement
      if (!active || !container.contains(active)) return null
      const style = getComputedStyle(active)
      return { name: `${active.tagName.toLowerCase()} "${(active.getAttribute('aria-label') ?? active.textContent ?? '').trim().slice(0, 24)}"`, outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 }
    })
    if (!stop) break
    if (!stop.outline) bare.push(stop.name)
    await page.keyboard.press(key)
  }
  return { stops, bare }
}

async function check(page: Page, info: TestInfo, name: string, root: Locator, keys: 'Tab' | 'ArrowRight' | 'none' = 'Tab') {
  await expect(root).toBeVisible()
  await info.attach(`${name}.png`, { body: await page.screenshot(), contentType: 'image/png' })
  if (await forcesColours(page)) {
    const { checked, found } = await unreadable(root)
    expect(checked, `${name}: something was measured`).toBeGreaterThan(0)
    expect.soft(found, `${name}: text and icons in system colours, apart from their background`).toEqual([])
  } else {
    info.annotations.push({ type: 'colours', description: `${name}: this engine keeps the authored colours under forced-colors emulation` })
  }
  if (keys === 'none') return
  const { stops, bare } = await outlinedStops(page, root, keys)
  expect(stops, `${name}: the walk reached controls`).toBeGreaterThan(0)
  expect.soft(bare, `${name}: keyboard stops with no outline`).toEqual([])
}

async function setUp(api: Api) {
  const workspaceId = await api.workspaceId()
  const tag = `e2e-fc-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspaceId, tag)
  return { workspaceId, tag, project }
}

async function opened(page: Page, path: string) {
  await page.goto(path)
  expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches), 'forced colours are emulated').toBe(true)
}

test('chat action bar, thread panel and sidebar', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const { workspaceId, tag } = await setUp(api)
  const channel = await api.createChannel(workspaceId, tag)
  const send = async (bodyMd: string, threadRootId: string | null) => {
    const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: HEADERS(), data: { bodyMd, threadRootId, replyToId: null } })
    expect(sent.ok(), await sent.text()).toBe(true)
    return ((await sent.json()) as { id: string }).id
  }
  const root = await send('A message with a **thread**', null)
  await send('A reply with a [link](https://example.test)', root)
  await logIn(page, accountA.email)

  await opened(page, `/w/${workspaceId}/c/${channel.conversationId}`)
  await check(page, info, 'sidebar', page.locator('aside#workspace-nav'))
  const message = page.locator('.transcript').getByText('A message with a').first()
  await message.hover()
  // The arrows walk the bar; Tab stops on it once.
  await check(page, info, 'chat action bar', page.getByRole('toolbar', { name: 'Quick message actions' }).first(), 'ArrowRight')

  await opened(page, `/w/${workspaceId}/c/${channel.conversationId}/t/${root}`)
  await expect(page.locator('.thread-panel').getByText('A reply with a')).toBeVisible()
  await check(page, info, 'thread panel', page.locator('.thread-panel'))
})

test('graph text: the workflow graph', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const { workspaceId, project } = await setUp(api)
  await logIn(page, accountA.email)
  await opened(page, `/w/${workspaceId}/projects/${project.id}/workflow`)
  await page.getByRole('tab', { name: /^Transitions/ }).click()
  await page.getByRole('button', { name: 'Graph', exact: true }).click()
  // The graph is pointed at, not tabbed through: its rows are reached in the list view.
  await check(page, info, 'workflow graph', page.locator('svg.wfe-graph'), 'none')
})

test('graph text: the timeline', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const { workspaceId, project } = await setUp(api)
  const today = new Date().toISOString().slice(0, 10)
  const made = await request.post(`/v1/projects/${project.id}/tickets`, { headers: HEADERS(), data: { title: 'A dated ticket', dueOn: today } })
  expect(made.ok(), await made.text()).toBe(true)
  await logIn(page, accountA.email)
  await opened(page, `/w/${workspaceId}/projects/${project.id}/timeline`)
  await check(page, info, 'timeline', page.locator('svg.gantt-svg'), 'none')
})

test('the archive and trash screen', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const { workspaceId, tag, project } = await setUp(api)
  const archived = await api.createProject(workspaceId, `${tag} archived`)
  for (const [id, command] of [[project.id, 'trash'], [archived.id, 'archive']] as const) {
    expect((await request.post(`/v1/projects/${id}/commands/${command}`, { headers: HEADERS(), data: {} })).ok()).toBe(true)
  }
  await logIn(page, accountA.email)
  await opened(page, `/w/${workspaceId}/settings/space-trash`)
  await page.getByRole('searchbox', { name: 'Search by name' }).fill(tag)
  await expect(page.locator('.life-trash-list > li').filter({ hasText: tag })).toHaveCount(1)
  await check(page, info, 'trash tab', page.locator('.life-trash'))
  await page.getByRole('tab', { name: /^Archived/ }).click()
  await expect(page.locator('.life-trash-list > li').filter({ hasText: `${tag} archived` })).toBeVisible()
  await check(page, info, 'archive tab', page.locator('.life-trash'))
})
