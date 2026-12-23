import { createHash, randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * L25: every text on the main screens, panels, dialogs and menus reads against what is behind it, in the light and in the
 * dark theme: 4.5:1, or 3:1 for large text (24px, or 18.66px bold). Marks that carry a state alone (state dots, unread
 * badges) reach 3:1 against their surroundings. Disabled controls are not measured (WCAG 1.4.3 exempts them).
 *
 * The data is made for the test: chips of every kind and priority, an overdue date, done and canceled states, a Sprint
 * and a Milestone, a Doc with a checklist and code, a channel, and an unread DM from another person.
 *
 * Beyond the screens: the consent page of a connected app, a notice, the drop targets while something is dragged, and the
 * phone's sheets.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : {}) as T
}

type Seed = { workspaceId: string; projectId: string; overdueKey: string; channelId: string; channelName: string; dmId: string; docId: string; docTitle: string; tag: string }
let seed: Seed

test.beforeAll(async () => {
  const a = await newRequest.newContext({ baseURL: BASE })
  const b = await newRequest.newContext({ baseURL: BASE })
  const apiA = await apiAs(a, accountA.email)
  const apiB = await apiAs(b, accountB.email)
  const workspaceId = await apiA.workspaceId()
  const me = await apiA.me()
  const other = await apiB.me()
  const tag = randomUUID().slice(0, 6)
  const project = await apiA.createProject(workspaceId, `e2e-contrast ${tag}`)
  const label = await call<{ id: string }>(a, 'POST', `/v1/projects/${project.id}/labels`, { name: 'backend' })
  const coloured = await call<{ id: string }>(a, 'POST', `/v1/projects/${project.id}/labels`, { name: 'design', color: '#7c3aed' })

  const epic = await call<{ id: string }>(a, 'POST', `/v1/projects/${project.id}/tickets`, { title: 'An epic', hierarchyKind: 'EPIC' })
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const tickets: Array<{ id: string; key: string; revisionNo: number }> = []
  for (const [index, priority] of (['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const).entries()) {
    const ticket = await apiA.createTicket(project.id, `A ${priority.toLowerCase()} ticket ${tag}`)
    const changed = await call<{ revisionNo: number }>(a, 'PATCH', `/v1/tickets/${ticket.id}`, {
      expectedRevision: ticket.revisionNo,
      priority,
      assigneeId: me.id,
      labelIds: index % 2 ? [label.id, coloured.id] : [label.id],
      dueOn: index === 3 ? yesterday : null,
      parentId: index === 0 ? epic.id : null,
    })
    tickets.push({ id: ticket.id, key: ticket.key, revisionNo: changed.revisionNo })
  }
  await call(a, 'POST', `/v1/projects/${project.id}/tickets`, { title: 'A subtask', hierarchyKind: 'SUBTASK', parentId: tickets[0]!.id })
  // One ticket in each closing state and one in progress (its chip is a tint with its own text colour), so their chips and dots are on the board.
  const board = await apiA.board(project.id)
  for (const [at, name] of [[1, /done/i], [2, /cancel/i], [3, /progress/i]] as const) {
    const column = board.columns.find((c) => name.test(c.name))
    if (column) await apiA.moveTicket(tickets[at]!.id, column.stateId, tickets[at]!.revisionNo)
  }
  const today = new Date().toISOString().slice(0, 10)
  const inTwoWeeks = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10)
  const sprint = await apiA.createSprint(project.id, `Sprint ${tag}`, today, inTwoWeeks)
  await apiA.sprintCommand(sprint.id, 'start', sprint.version)
  await apiA.createMilestone(project.id, `Milestone ${tag}`)

  const docTitle = `e2e-contrast doc ${tag}`
  const doc = await apiA.createDoc(workspaceId, docTitle)
  await call(a, 'PUT', `/v1/docs/${doc.id}/content`, {
    expectedRevisionNo: doc.revisionNo,
    title: docTitle,
    contentMd: '# Heading\n\n- [ ] one\n  - [x] two\n\n> A quote\n\n```ts\nconst x = 1 // a comment\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n',
  })

  const channelName = `e2e-contrast-${tag}`
  const channel = await apiA.createChannel(workspaceId, channelName)
  await call(a, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: 'Hello **all**, see `code` and a [link](https://example.test).', threadRootId: null, replyToId: null })
  // Another person writes to A: an unread DM puts badges on the rail, the Inbox and the conversation list.
  const dm = await call<{ id: string }>(b, 'POST', `/v1/workspaces/${workspaceId}/dms`, { userIds: [other.id, me.id] })
  await call(b, 'POST', `/v1/conversations/${dm.id}/messages`, { bodyMd: `An unread note ${tag}`, threadRootId: null, replyToId: null })

  seed = { workspaceId, projectId: project.id, overdueKey: tickets[3]!.key, channelId: channel.conversationId, channelName, dmId: dm.id, docId: doc.id, docTitle, tag }
  await a.dispose()
  await b.dispose()
})

type Failure = { what: string; text: string; ratio: number; need: number; count: number }

/** Runs in the page: every visible text and state mark that misses its contrast, grouped by element class. */
function measure(): Failure[] {
  // rgb()/rgba() give channels of 0-255; a color-mix() is computed as color(srgb r g b / a), with channels of 0-1.
  const parse = (value: string) => {
    const numbers = (value.match(/[\d.]+/g) ?? ['0', '0', '0', '0']).map(Number)
    return value.startsWith('color(srgb ') ? [numbers[0]! * 255, numbers[1]! * 255, numbers[2]! * 255, numbers[3] ?? 1] : numbers
  }
  const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  const luminance = (c: number[]) => 0.2126 * channel(c[0]!) + 0.7152 * channel(c[1]!) + 0.0722 * channel(c[2]!)
  const over = (top: number[], below: number[]) => { const alpha = top[3] ?? 1; return [0, 1, 2].map((i) => top[i]! * alpha + below[i]! * (1 - alpha)) }
  const ratio = (a: number[], b: number[]) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05) }
  /** The solid colour behind an element, or null behind an image or gradient (not measured). */
  const behind = (start: Element | null): number[] | null => {
    const layers: number[][] = []
    for (let node = start; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.backgroundImage !== 'none') return null
      const colour = parse(style.backgroundColor)
      if ((colour[3] ?? 1) > 0) layers.push(colour)
      if ((colour[3] ?? 1) === 1) break
    }
    let colour = [255, 255, 255]
    for (const layer of layers.reverse()) colour = over(layer, colour)
    return colour
  }
  const opacity = (node: Element) => { let value = 1; for (let n: Element | null = node; n; n = n.parentElement) value *= Number(getComputedStyle(n).opacity); return value }
  const shown = (node: Element) => {
    const box = node.getBoundingClientRect()
    if (box.width < 3 || box.height < 3 || box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth) return false
    return getComputedStyle(node).visibility === 'visible'
  }
  const out = new Map<string, Failure>()
  const note = (node: Element, text: string, value: number, need: number) => {
    const what = `${node.tagName.toLowerCase()}.${(node.getAttribute('class') ?? '').trim().split(/\s+/).slice(0, 2).join('.')}`
    const seen = out.get(what)
    if (seen) { seen.count += 1; seen.ratio = Math.min(seen.ratio, value); return }
    out.set(what, { what, text: text.slice(0, 24), ratio: Math.round(value * 100) / 100, need, count: 1 })
  }
  for (const node of document.querySelectorAll('body *')) {
    const text = [...node.childNodes].filter((child) => child.nodeType === Node.TEXT_NODE).map((child) => child.textContent?.trim() ?? '').join('')
    if (!text || !shown(node)) continue
    if (node.closest('[disabled], [aria-disabled="true"], .visually-hidden, [aria-hidden="true"] svg')) continue
    const style = getComputedStyle(node)
    const below = behind(node instanceof SVGElement ? node.closest('svg')?.parentElement ?? null : node)
    const alpha = opacity(node)
    if (!below || alpha === 0) continue
    const ink = parse(node instanceof SVGElement ? style.fill : style.color)
    const value = ratio(over([ink[0]!, ink[1]!, ink[2]!, (ink[3] ?? 1) * alpha], below), below)
    const size = parseFloat(style.fontSize)
    const need = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5
    if (value < need) note(node, text, value, need)
  }
  // Marks that stand for a state on their own.
  for (const node of document.querySelectorAll('.state-dot, .rail-badge, .mobile-tab-badge, .nav-count')) {
    if (!shown(node) || node.closest('[disabled]')) continue
    // A badge with a number is read by its number, which is measured as text above; only a mark without text (a status
    // dot, an empty unread dot) is read by its fill, so only that fill must stand out from what is behind it.
    if (node.textContent?.trim()) continue
    const fill = parse(getComputedStyle(node).backgroundColor)
    const below = behind(node.parentElement)
    if (!below || (fill[3] ?? 1) === 0) continue
    const value = ratio(over(fill, below), below)
    if (value < 3) note(node, '(mark)', value, 3)
  }
  return [...out.values()]
}

async function settle(page: Page) {
  await expect(page.getByRole('heading').first()).toBeVisible()
  // Only what is shown: a hidden live region may say Loading while nothing on screen waits.
  await expect(page.locator('[role="status"]').filter({ hasText: /^Loading/, visible: true })).toHaveCount(0)
  // Loading is done when nothing runs forever: a skeleton or spinner (the Board's `.board-loading`) is an animation
  // without end. If one never goes, this fails and names it: a screen that never finishes loading is a fault to see.
  await expect.poll(() => page.evaluate(() => document.getAnimations()
    .filter((animation) => !Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)))
    .map((animation) => {
      const target = (animation.effect as KeyframeEffect | null)?.target
      return target instanceof Element ? `${target.tagName.toLowerCase()}.${[...target.classList].join('.')} (parent ${target.parentElement?.className ?? ''})` : String(animation.id)
    })
    .join(', ')), { message: 'an animation without end (still loading)' }).toBe('')
  // Colours are read at their end state: a fade or a hover transition still running would be measured half way. Only an
  // animation with an end can be finished.
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) if (Number.isFinite(Number(animation.effect?.getComputedTiming().endTime))) animation.finish()
  })
}

type Screen = { name: string; open: (page: Page) => Promise<void> }

/** What a page fails, named for the report. */
async function misses(page: Page, name: string): Promise<string[]> {
  await settle(page)
  return (await page.evaluate(measure)).map((miss) => `${name}: ${miss.what} "${miss.text}" ${miss.ratio}:1 < ${miss.need}:1 (${miss.count}x)`)
}

/**
 * What a drag carries, made in the page: a file, or the data of a drag inside the app. The test sends the drag events
 * itself and never a drop, so the marks show and nothing is added or moved.
 */
function dragging(page: Page, type: string, value = '') {
  return page.evaluateHandle(([kind, data]) => {
    const transfer = new DataTransfer()
    if (kind === 'Files') transfer.items.add(new File(['contrast'], 'contrast.txt', { type: 'text/plain' }))
    else transfer.setData(kind, data)
    return transfer
  }, [type, value] as const)
}

function screens(): Screen[] {
  const w = `/w/${seed.workspaceId}`
  const p = `${w}/projects/${seed.projectId}`
  const go = (path: string) => async (page: Page) => { await page.goto(path) }
  return [
    { name: 'home', open: go(w) },
    { name: 'inbox', open: go(`${w}/inbox`) },
    { name: 'channel', open: go(`${w}/c/${seed.channelId}`) },
    { name: 'dm', open: go(`${w}/c/${seed.dmId}`) },
    { name: 'projects', open: go(`${w}/projects`) },
    { name: 'overview', open: go(p) },
    { name: 'board', open: go(`${p}/work?layout=board`) },
    { name: 'list', open: go(`${p}/work?layout=list`) },
    { name: 'table', open: go(`${p}/work?layout=table`) },
    { name: 'ticket panel', open: go(`${w}/tickets/${seed.overdueKey}`) },
    { name: 'planning', open: go(`${p}/planning`) },
    { name: 'timeline', open: go(`${p}/timeline`) },
    { name: 'calendar', open: go(`${p}/timeline?mode=calendar`) },
    { name: 'project settings', open: go(`${p}/settings`) },
    { name: 'workflow editor', open: go(`${p}/workflow`) },
    { name: 'automation', open: go(`${w}/automation`) },
    { name: 'docs home', open: go(`${w}/docs`) },
    { name: 'doc', open: go(`${w}/docs?doc=${seed.docId}`) },
    { name: 'directory', open: go(`${w}/directory`) },
    { name: 'search', open: async (page) => {
      // The index follows the writes: ask again until the tickets in progress, done and cancelled are among the results, so that their marks are measured.
      await expect(async () => {
        await page.goto(`${w}/search?q=${seed.tag}`)
        for (const state of ['in_progress', 'done', 'canceled']) await expect(page.locator(`.search-hit .state-dot.state-${state}`)).toBeVisible({ timeout: 2_000 })
      }).toPass()
    } },
    { name: 'settings profile', open: go(`${w}/settings`) },
    { name: 'settings notifications', open: go(`${w}/settings/notifications`) },
    { name: 'settings appearance', open: go(`${w}/settings/appearance`) },
    { name: 'admin members', open: go(`${w}/settings/admin/members`) },
    { name: 'new ticket panel', open: async (page) => { await page.goto(`${p}/work`); await page.getByRole('button', { name: /Create ticket/ }).first().click(); await expect(page.locator('aside.create-panel')).toBeVisible() } },
    { name: 'new project dialog', open: async (page) => { await page.goto(`${w}/projects`); await page.getByRole('button', { name: /New project/ }).filter({ visible: true }).first().click(); await expect(page.getByRole('dialog')).toBeVisible() } },
    { name: 'profile menu', open: async (page) => { await page.goto(w); await page.locator('.rail').getByRole('button').last().click(); await expect(page.getByRole('menu')).toBeVisible() } },
    { name: 'not found', open: go(`${w}/no-such-page`) },
  ]
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`contrast in the ${scheme} theme`, () => {
    test.use({ colorScheme: scheme, viewport: { width: 1280, height: 800 } })

    test('every main screen, panel, dialog and menu', async ({ page }) => {
      test.setTimeout(240_000)
      await logIn(page, accountA.email)
      const failures: string[] = []
      for (const screen of screens()) {
        await screen.open(page)
        await settle(page)
        for (const miss of await page.evaluate(measure)) failures.push(`${screen.name}: ${miss.what} "${miss.text}" ${miss.ratio}:1 < ${miss.need}:1 (${miss.count}x)`)
      }
      expect(failures, failures.join('\n')).toEqual([])
    })

    // WCAG 1.4.11: what shows where the keyboard is must stand out 3:1 from what is around it. The ring was a 45% yellow (1.3:1).
    test('the keyboard focus ring', async ({ page }) => {
      await logIn(page, accountA.email)
      await page.goto(`/w/${seed.workspaceId}/projects/${seed.projectId}/work?layout=board`)
      await settle(page)
      const weak: string[] = []
      let stops = 0
      for (let step = 0; step < 12; step += 1) {
        await page.keyboard.press('Tab')
        const result = await page.evaluate(() => {
          const element = document.activeElement
          if (!element || element === document.body) return null
          const parse = (value: string) => {
            const numbers = (value.match(/[\d.]+/g) ?? ['0', '0', '0', '1']).map(Number)
            return value.startsWith('color(srgb ') ? [numbers[0]! * 255, numbers[1]! * 255, numbers[2]! * 255, numbers[3] ?? 1] : [numbers[0]!, numbers[1]!, numbers[2]!, numbers[3] ?? 1]
          }
          const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
          const luminance = (c: number[]) => 0.2126 * channel(c[0]!) + 0.7152 * channel(c[1]!) + 0.0722 * channel(c[2]!)
          const style = getComputedStyle(element)
          const ringText = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 ? style.outlineColor : (style.boxShadow.match(/(rgba?\([^)]*\)|color\([^)]*\))/) ?? [])[0]
          if (!ringText) return { name: String(element.tagName), none: true, ratio: 0 }
          let below = [255, 255, 255]
          const layers: number[][] = []
          for (let node: Element | null = element.parentElement; node; node = node.parentElement) {
            const colour = parse(getComputedStyle(node).backgroundColor)
            if (colour[3]! > 0) layers.push(colour)
            if (colour[3] === 1) break
          }
          for (const layer of layers.reverse()) below = [0, 1, 2].map((i) => layer[i]! * layer[3]! + below[i]! * (1 - layer[3]!))
          const ring = parse(ringText)
          const shown = [0, 1, 2].map((i) => ring[i]! * ring[3]! + below[i]! * (1 - ring[3]!))
          const [hi, lo] = [luminance(shown), luminance(below)].sort((a, b) => b - a)
          return { name: `${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 20)}"`, none: false, ratio: Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100 }
        })
        if (!result) continue
        stops += 1
        if (result.none || result.ratio < 3) weak.push(`${result.name} ${result.ratio}:1`)
      }
      expect(stops, 'the walk reached controls').toBeGreaterThan(5)
      expect(weak, `focus rings under 3:1 in the ${scheme} theme`).toEqual([])
    })

    test('the sign-in page', async ({ page }) => {
      await page.goto('/login')
      await settle(page)
      const misses = await page.evaluate(measure)
      expect(misses.map((m) => `${m.what} "${m.text}" ${m.ratio}:1`), 'sign-in page').toEqual([])
    })

    test('a notice and the drop targets while something is dragged', async ({ page, expectProblem, allowProblem }) => {
      await logIn(page, accountA.email)
      const w = `/w/${seed.workspaceId}`
      const failures: string[] = []

      // A notice. A failed save keeps its notice until it is dismissed (no timer to race); its text and its button are
      // those of every notice: only the border colour differs by kind.
      const subscription = '**/v1/projects/*/subscription'
      expectProblem(/^500 PUT .*\/v1\/projects\/[^/]+\/subscription$/)
      allowProblem(/status of 500/)
      await page.route(subscription, (route) => route.request().method() === 'GET'
        ? route.continue()
        : route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'e2e-contrast' }) }))
      await page.goto(`${w}/projects/${seed.projectId}`)
      await page.locator('.watch-chip').click()
      const notice = page.locator('.notice-error')
      await expect(notice).toBeVisible()
      failures.push(...await misses(page, 'error notice'))
      await notice.getByRole('button', { name: 'Dismiss' }).click()
      await page.unroute(subscription)

      // A channel: a file over the writing box, and a conversation dragged in the chat list over a section and a slot. The
      // sections are the person's own, kept in this browser: one is made here with the test's DM and channel.
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
        `penfii.chat.sections.${seed.workspaceId}`,
        JSON.stringify({ sections: [{ id: 'e2e-contrast', name: 'Contrast', conversationIds: [seed.dmId, seed.channelId] }] }),
      ] as const)
      await page.goto(`${w}/c/${seed.channelId}`)
      await settle(page)
      await page.locator('.file-drop').filter({ visible: true }).first().dispatchEvent('dragenter', { dataTransfer: await dragging(page, 'Files') })
      await expect(page.locator('.file-drop-overlay')).toBeVisible()
      const conversation = await dragging(page, 'text/plain', seed.channelId)
      const slots = page.locator('li.conv-slot')
      await slots.filter({ hasText: seed.channelName }).dispatchEvent('dragstart', { dataTransfer: conversation })
      // The section's own header: the only fold that can be dragged.
      await page.locator('.tree-fold[draggable="true"]').filter({ hasText: 'Contrast' }).dispatchEvent('dragover', { dataTransfer: conversation })
      await expect(page.locator('.tree-block.drop-on')).toBeVisible()
      await slots.first().dispatchEvent('dragover', { dataTransfer: conversation })
      await expect(page.locator('li.conv-slot.drop-before')).toBeVisible()
      failures.push(...await misses(page, 'chat drop targets'))
      await slots.filter({ hasText: seed.channelName }).dispatchEvent('dragend', { dataTransfer: conversation })

      // The Doc tree: a page dragged over a page, and the empty Projects it could go to.
      await page.goto(`${w}/docs`)
      const row = page.locator('.doc-tree-row').filter({ hasText: seed.docTitle })
      const doc = await dragging(page, 'text/x-penfii-doc', seed.docId)
      await row.dispatchEvent('dragstart', { dataTransfer: doc })
      await row.dispatchEvent('dragover', { dataTransfer: doc })
      await expect(row).toHaveClass(/is-drop/)
      failures.push(...await misses(page, 'doc tree drop'))
      await row.dispatchEvent('dragend', { dataTransfer: doc })

      expect(failures, failures.join('\n')).toEqual([])
    })

    test('the consent page of a connected app', async ({ page }) => {
      // An app is registered and asks for access: only on the disposable stack, where MCP sign-in is switched on.
      test.skip(process.env.E2E_MCP_OAUTH !== '1' || Boolean(process.env.E2E_REMOTE_ORIGIN), 'needs the disposable stack with MCP sign-in')
      await logIn(page, accountA.email)
      const origin = new URL(BASE).origin
      const redirect = `${origin}/e2e-contrast-callback`
      const registered = await page.request.post('/oauth/register', { data: { client_name: 'e2e-contrast', redirect_uris: [redirect], token_endpoint_auth_method: 'none' } })
      expect(registered.status()).toBe(201)
      const { client_id: clientId } = await registered.json() as { client_id: string }
      const query = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: 'ticket:read ticket:write doc:read', state: 'contrast',
        code_challenge: createHash('sha256').update(randomUUID()).digest('base64url'), code_challenge_method: 'S256', resource: `${origin}/mcp`,
      })
      await page.goto(`/oauth/authorize?${query}`)
      await page.waitForURL(/\/consent\?request=/)
      await page.locator('.consent-actions button.btn-primary').waitFor()
      // The groups are folded: open them, so the rows are measured too. The request is left unanswered (no access given).
      const details = page.locator('button.consent-details[aria-expanded="false"]')
      while (await details.count() > 0) await details.first().click()
      const failures = await misses(page, 'consent')
      expect(failures, failures.join('\n')).toEqual([])
    })

    test('the phone: tab bar, board and its move sheet', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await logIn(page, accountA.email)
      const failures: string[] = []
      const check = async (name: string) => { await settle(page); for (const miss of await page.evaluate(measure)) failures.push(`${name}: ${miss.what} "${miss.text}" ${miss.ratio}:1 < ${miss.need}:1`) }
      await page.goto(`/w/${seed.workspaceId}`)
      await check('phone home')
      await page.goto(`/w/${seed.workspaceId}/projects/${seed.projectId}/work?layout=board`)
      await check('phone board')
      // The card's own move button ("Move KEY"), which opens the sheet of columns; not "Move KEY to top".
      await page.getByRole('button', { name: /^Move [A-Z0-9]+-\d+$/ }).first().click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await check('phone move sheet')
      expect(failures, failures.join('\n')).toEqual([])
    })

    test('the phone: the other sheets', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await logIn(page, accountA.email)
      const w = `/w/${seed.workspaceId}`
      const failures: string[] = []
      const sheet = async (title: string, opener: Locator) => {
        await opener.click()
        const dialog = page.getByRole('dialog', { name: title })
        await expect(dialog).toBeVisible()
        failures.push(...await misses(page, `phone sheet "${title}"`))
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(dialog).toBeHidden()
      }
      const button = (name: string) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first()
      // A ticket: saving it (rows with a hint and a chosen one) and its other actions.
      await page.goto(`${w}/tickets/${seed.overdueKey}`)
      await sheet('Save', button('Save'))
      await sheet('More actions', button('More actions'))
      // A channel: a message's actions (with the reactions) and attaching a file.
      await page.goto(`${w}/c/${seed.channelId}`)
      await sheet('Message actions', button('Message actions'))
      await sheet('Attach file', button('Attach file'))
      // A Doc's information.
      await page.goto(`${w}/docs?doc=${seed.docId}`)
      await sheet('About this page', button('Show info panel'))
      // The account: switching the workspace.
      await page.goto(`${w}/settings`)
      await sheet('Switch workspace', page.locator('.mobile-account-rows').getByRole('button', { name: /^Switch workspace/ }))
      expect(failures, failures.join('\n')).toEqual([])
    })
  })
}
