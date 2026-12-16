import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

const screenSizes = [
  { name: 'phone', widths: [320, 640], phone: true },
  { name: 'desktop', widths: [960, 1366, 1920, 3840], phone: false },
]
const heights = [480, 600, 950]
const qaName = (kind: string) => `e2e-pfi094-${kind}-${randomUUID().slice(0, 8)}`

async function openWorkspace(page: Page) {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  return { api, workspaceId, base: `/w/${workspaceId}` }
}

async function seedConversation(api: Api, workspaceId: string) {
  const channel = await api.createChannel(workspaceId, qaName('chat'))
  const path = `/w/${workspaceId}/c/${channel.conversationId}`
  const message = 'A message with enough text to check its reading width. '.repeat(10).trim()
  const response = await api.request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: message },
  })
  expect(response.status()).toBe(201)
  const { id } = await response.json() as { id: string }
  return { path, thread: `${path}/t/${id}`, message }
}

function pageWidths(page: Page) {
  return page.evaluate(() => ({ page: document.documentElement.scrollWidth, viewport: window.innerWidth }))
}

for (const { name, widths, phone } of screenSizes) {
  for (const theme of ['light', 'dark'] as const) {
    test(`the main screens and Settings categories reflow on ${name} in ${theme}`, async ({ page }) => {
      await checkScreens(page, theme, widths, phone)
    })
  }
}

async function checkScreens(page: Page, theme: 'light' | 'dark', widths: number[], phone: boolean) {
  await page.setViewportSize({ width: widths[0], height: heights[0] })
  await page.emulateMedia({ colorScheme: theme })
  const { api, workspaceId, base } = await openWorkspace(page)
  const chat = await seedConversation(api, workspaceId)
  const project = await api.createProject(workspaceId, qaName('project'))
  const ticket = await api.createTicket(project.id, `A long ticket title. ${'Schedule a project review with the team. '.repeat(3)}`.trim())
  const projectPath = `${base}/projects/${project.id}`
  const screens = [
    { url: base, ready: '.home-page' },
    { url: `${base}/inbox?box=mentions`, ready: '.inbox-heading' },
    { url: `${base}/search?q=layout`, ready: '.search-page' },
    { url: chat.path, ready: '.conversation .composer' },
    { url: chat.thread, ready: '.thread-column .composer' },
    { url: `${base}/directory?screen=1`, ready: '.teams-page' },
    { url: `${base}/directory/teams`, ready: '.teams-page' },
    { url: `${base}/directory/members`, ready: '.teams-page' },
    { url: `${base}/projects`, ready: '.product-main .page-intro, .mobile-shell #workspace-nav' },
    { url: projectPath, ready: '.project-header' },
    { url: `${projectPath}/work?layout=board`, ready: '.board-viewport [data-ticket-id]' },
    { url: `${projectPath}/work?layout=table`, ready: '.work-table, .work-list' },
    { url: `${projectPath}/work?panel=ticket:${ticket.id}`, ready: '.ticket-panel .ticket-scroll' },
    { url: `${projectPath}/planning`, ready: '.planning-page' },
    { url: `${projectPath}/timeline`, ready: '.timeline' },
    { url: `${projectPath}/settings`, ready: '.project-settings' },
    { url: `${projectPath}/docs`, ready: '.doc-home' },
    { url: `${base}/docs`, ready: '.doc-home' },
  ]
  const settings = ['', '/account', '/notifications', '/appearance', '/apps', '/admin', '/admin/members', '/admin/teams',
    '/admin/invitations', '/admin/recovery', '/admin/integrations', '/admin/audit', '/admin/ticketFields']
  if (phone) screens.push({ url: `${base}/settings`, ready: '.mobile-shell.is-root .mobile-list' })

  for (const { url, ready } of screens) {
    await page.goto(url)
    await test.step(url.slice(base.length) || 'Home', async () => {
      await checkViewports(page, widths, ready)
    })
  }

  for (const path of settings) {
    // The profile uses a query marker to push it from the Settings root on a phone.
    const url = `${base}/settings${path || '?screen=profile'}`
    await page.goto(url)
    await test.step(`/settings${path}`, async () => {
      await checkViewports(page, widths, phone ? '.mobile-shell.is-push .product-main .page-scroll' : '.settings-modal-page .page-scroll')
    })
  }
  if (theme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  else await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark')
}

async function checkViewports(page: Page, widths: number[], ready: string) {
  for (const width of widths) {
    for (const height of heights) {
      await page.setViewportSize({ width, height })
      await expect(page.locator(ready).first(), `screen at ${width}×${height}`).toBeVisible()
      const dimensions = await pageWidths(page)
      expect.soft(dimensions.page, `page width at ${width}×${height}`).toBe(dimensions.viewport)
    }
  }
}

test('on a phone, fold Docs home, follow a document, and open Settings as a page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { api, workspaceId } = await openWorkspace(page)
  const title = qaName('doc')
  await api.createDoc(workspaceId, title)
  await page.getByRole('navigation', { name: 'Main menu' }).getByRole('link', { name: 'Docs' }).click()
  const home = page.getByRole('heading', { name: 'Doc home', exact: true })
  const fold = page.getByRole('button', { name: 'Documents: Docs home' })
  const documentTitle = page.locator('.mobile-bar').getByRole('heading', { name: title, exact: true })
  await expect(home).toBeVisible()
  await expect(fold).toHaveAttribute('aria-expanded', 'false')
  await fold.click()
  await page.getByRole('navigation', { name: 'Document list' }).getByText(title, { exact: true }).click()
  await expect(documentTitle).toBeVisible()
  await page.getByRole('button', { name: 'Back to Docs' }).click()
  await expect(home).toBeVisible()
  await fold.click()
  await fold.click()
  await expect(fold).toHaveAttribute('aria-expanded', 'false')
  await expect(home).toBeVisible()
  await page.goForward()
  await expect(documentTitle).toBeVisible()
  await page.goBack()
  await expect(home).toBeVisible()
  await page.getByRole('link', { name: 'Account' }).click()
  await page.getByRole('link', { name: 'Notifications' }).click()
  await expect(page.locator('.mobile-bar').getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('desktop Settings keeps a draft and returns keyboard focus when dismissed', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 480 })
  await page.emulateMedia({ colorScheme: 'dark' })
  const { api, workspaceId } = await openWorkspace(page)
  const chat = await seedConversation(api, workspaceId)
  await page.goto(chat.path)
  const editor = page.locator('.composer textarea.md-textarea')
  const draft = 'Keep this draft while Settings is open.'
  await editor.fill(draft)
  const trigger = page.locator('.rail .user-button')
  await trigger.press('Enter')
  const settingsButton = page.getByRole('menu', { name: accountA.name }).getByRole('menuitem', { name: 'Settings', exact: true })
  await settingsButton.press('Enter')
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible()
  await checkDialogSize(settings, 'lg', 64)
  await expect(page.locator('html')).toHaveClass(/m-scroll-locked/)
  expect(await page.locator('html').evaluate((element) => getComputedStyle(element).overflow)).toBe('hidden')
  await settings.getByRole('link', { name: 'Notifications' }).click()
  await expect(page).toHaveURL(/\/settings\/notifications$/)
  await settings.getByRole('link', { name: 'Invitations' }).click()
  const inviteButton = settings.getByRole('button', { name: 'Invite member' })
  await inviteButton.press('Enter')
  const invite = page.getByRole('dialog', { name: 'Invite member' })
  await expect(invite.getByRole('textbox', { name: 'Email' })).toBeVisible()
  await checkDialogSize(invite, 'sm', 28.75)
  // No production screen uses the medium variant yet. Check its CSS on this live dialog.
  await invite.evaluate((element) => element.setAttribute('data-size', 'md'))
  await checkDialogSize(invite, 'md', 40)
  await page.keyboard.press('Escape')
  await expect(invite).toHaveCount(0)
  await expect(inviteButton).toBeFocused()
  await expect(page.locator('html')).toHaveClass(/m-scroll-locked/)
  await page.keyboard.press('Escape')
  await expect(settings).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveClass(/m-scroll-locked/)
  await expect(trigger).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(trigger).toBeFocused()
  expect(await trigger.evaluate((element) => element.matches(':focus-visible') && getComputedStyle(element).boxShadow !== 'none')).toBe(true)
  await expect(editor).toHaveText(draft)
  await expect(page).toHaveURL(new RegExp(`${chat.path}$`))
})

async function checkDialogSize(dialog: Locator, size: 'sm' | 'md' | 'lg', widthInRem: number) {
  await expect(dialog).toHaveAttribute('data-size', size)
  const geometry = await dialog.evaluate((element) => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    const { width, top, bottom } = element.getBoundingClientRect()
    return { rem, width, top, bottom, viewportWidth: innerWidth, viewportHeight: innerHeight, maxHeight: parseFloat(getComputedStyle(element).maxHeight) }
  })
  expect(geometry.width).toBeCloseTo(Math.min(widthInRem * geometry.rem, geometry.viewportWidth - 2 * geometry.rem), 0)
  expect(geometry.maxHeight).toBeCloseTo(geometry.viewportHeight - 2 * geometry.rem, 0)
  expect(geometry.top).toBeGreaterThanOrEqual(0)
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight)
}

test('chat and board keep their controls reachable and restore stored pane widths', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 950 })
  const { api, workspaceId, base } = await openWorkspace(page)
  const chat = await seedConversation(api, workspaceId)
  await page.evaluate(() => {
    localStorage.setItem('penfii.contextNavWidth', '300')
    localStorage.setItem('penfii.threadWidth', '440')
    localStorage.setItem('penfii.ticketPanelWidth', '540')
  })
  await page.goto(chat.thread)
  const thread = page.locator('.thread-column')
  const readWidth = (locator: Locator) => locator.evaluate((element) => Math.round(element.getBoundingClientRect().width))
  await expect.poll(() => readWidth(page.locator('#workspace-nav'))).toBe(300)
  await expect.poll(() => readWidth(thread)).toBe(440)
  await expectToolsFit(thread.locator('.composer'))
  await page.setViewportSize({ width: 320, height: 600 })
  await expectToolsFit(thread.locator('.composer'))
  await page.setViewportSize({ width: 1920, height: 950 })
  await expect.poll(() => readWidth(thread)).toBe(440)
  await page.goto(chat.path)
  const text = page.locator('.message-main').filter({ hasText: chat.message })
  await expect(text).toBeVisible()
  await page.setViewportSize({ width: 3840, height: 950 })
  const line = await text.evaluate((element) => ({ width: element.getBoundingClientRect().width, rem: parseFloat(getComputedStyle(document.documentElement).fontSize) }))
  expect(line.width).toBeLessThanOrEqual(56 * line.rem)
  await page.setViewportSize({ width: 320, height: 600 })
  await expect(page.locator('.mobile-shell')).toBeVisible()
  expect((await text.boundingBox())?.x).toBeLessThanOrEqual(55)
  await expectToolsFit(page.locator('.composer'))

  const project = await api.createProject(workspaceId, qaName('board'))
  const ticket = await api.createTicket(project.id, 'Check the board at a short height')
  const work = `${base}/projects/${project.id}/work`
  await page.setViewportSize({ width: 1920, height: 950 })
  await page.goto(`${work}?panel=ticket:${ticket.id}`)
  await expect.poll(() => readWidth(page.locator('.ticket-panel'))).toBe(540)
  await expect(page.locator('.ticket-panel .comment-composer textarea')).toBeVisible()
  await page.setViewportSize({ width: 1366, height: 750 })
  await page.goto(work)
  const header = page.locator('.project-header')
  const toolbar = page.locator('.board-toolbar')
  const height = (locator: Locator) => locator.evaluate((element) => element.getBoundingClientRect().height)
  const tallHeader = await height(header)
  const tallToolbar = await height(toolbar)
  await page.setViewportSize({ width: 1366, height: 600 })
  expect(await height(header)).toBeLessThan(tallHeader)
  expect(await height(toolbar)).toBeLessThan(tallToolbar)
  const board = page.locator('.board-viewport')
  expect(await board.evaluate((element) => { element.scrollLeft = element.scrollWidth; return element.scrollLeft })).toBeGreaterThan(0)
  await page.setViewportSize({ width: 320, height: 480 })
  await expect(page.locator('.mobile-shell')).toBeVisible()
  expect(await board.evaluate((element) => { element.scrollTop = element.scrollHeight; return element.scrollTop })).toBeGreaterThan(0)
  const dimensions = await pageWidths(page)
  expect(dimensions.page).toBe(dimensions.viewport)
})

async function expectToolsFit(composer: Locator) {
  // The row of a short box (M47): attach, Format, emoji and send stay inside the composer at every width.
  const row = await composer.locator('.md-row-tools').evaluate((element) => {
    const outside = element.closest('.composer')!.getBoundingClientRect()
    return Array.from(element.querySelectorAll('button'), (button) => button.getBoundingClientRect())
      .every(({ left, right, width }) => width > 0 && left >= outside.left - 1 && right <= Math.min(outside.right, innerWidth) + 1)
  })
  expect(row).toBe(true)
  // The toolbar is folded behind Format until it is opened; the choice is kept, so open it only when folded.
  const format = composer.getByRole('button', { name: 'Format' })
  if ((await format.getAttribute('aria-expanded')) === 'false') await format.click()
  const toolbar = composer.getByRole('toolbar')
  await expect(toolbar).toBeVisible()
  // Right after a resize the toolbar still shows the tools of the old width: it folds them into More once its resize
  // observer has reported and React has drawn the new count, a task after the resize. Wait for that state, not for time;
  // a toolbar that never fits still fails here.
  const measure = () => toolbar.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const outside = element.closest('.composer')!.getBoundingClientRect()
    const buttons = Array.from(element.querySelectorAll('button'), (button) => button.getBoundingClientRect())
    return {
      count: buttons.length,
      toolbarFits: bounds.left >= Math.max(outside.left, 0) - 1 && bounds.right <= Math.min(outside.right, innerWidth) + 1,
      fit: buttons.every(({ left, right, top, bottom, width, height }) =>
        width > 0 && height > 0 && left >= bounds.left - 1 && right <= bounds.right + 1 && top >= bounds.top - 1 && bottom <= bounds.bottom + 1),
      wrap: getComputedStyle(element).flexWrap,
    }
  })
  await expect.poll(async () => (await measure()).fit).toBe(true)
  const tools = await measure()
  expect(tools.count).toBeGreaterThan(0)
  expect(tools.toolbarFits).toBe(true)
  expect(tools.fit).toBe(true)
  // The Markdown editor's toolbar keeps one row and folds what does not fit into its "More" menu.
  expect(tools.wrap).toBe('nowrap')
}

test('QHD and continuous resize preserve text selection and page width', async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1440 })
  const { api, workspaceId } = await openWorkspace(page)
  const chat = await seedConversation(api, workspaceId)
  await page.goto(chat.path)
  const message = page.locator('.message-main').filter({ hasText: chat.message })
  await expect(message).toBeVisible()
  const renderedBody = message.locator('.md-body:not(.md-pending)')
  await expect(renderedBody).toBeVisible()
  const selection = 'A message with enough text'
  await renderedBody.evaluate((element, selected) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let text: Node | null = null
    let offset = 0
    while (walker.nextNode()) {
      const node = walker.currentNode
      const start = node.textContent!.indexOf(selected)
      if (start >= 0) { text = node; offset = start; break }
    }
    if (!text) throw new Error('selected phrase not found in the rendered message')
    const range = document.createRange()
    range.setStart(text, offset)
    range.setEnd(text, offset + selected.length)
    const current = window.getSelection()!
    current.removeAllRanges()
    current.addRange(range)
  }, selection)
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selection)
  for (const width of [2400, 1920, 1366, 960, 768, 1280, 1920, 2560]) {
    await page.setViewportSize({ width, height: width === 1366 ? 600 : 1440 })
    await expect.poll(async () => (await pageWidths(page)).page).toBe(width)
    // Keep the original browser selection: rebuilding it here would hide a loss caused by the resize.
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selection)
  }
})

test('dense board data stays scrollable and a drag is saved across reloads', async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1440 })
  const { api, workspaceId } = await openWorkspace(page)
  const project = await api.createProject(workspaceId, qaName('many cards'))
  const titles = Array.from({ length: 24 }, (_, index) => `${qaName(`card-${index}`)} ${String(index + 1).padStart(2, '0')}`)
  const tickets: Array<Awaited<ReturnType<typeof api.createTicket>>> = []
  for (const title of titles) tickets.push(await api.createTicket(project.id, title))
  const work = `/w/${workspaceId}/projects/${project.id}/work`
  await page.goto(work)
  const todo = page.getByRole('region', { name: 'Todo' })
  const doing = page.getByRole('region', { name: 'In Progress' })
  const columns = (await api.board(project.id)).columns
  const doingState = columns.find((column) => column.name === 'In Progress')!.stateId
  const first = todo.locator(`[data-ticket-id="${tickets[0]!.id}"]`)
  await expect(first).toBeVisible()
  await first.dragTo(doing)
  await expect(doing.getByText(titles[0]!, { exact: true })).toBeVisible()
  await expect.poll(async () => {
    const board = await api.board(project.id)
    return board.columns.find((column) => column.stateId === doingState)!.tickets.some((ticket) => ticket.id === tickets[0]!.id)
  }).toBe(true)
  await page.setViewportSize({ width: 960, height: 800 })
  await expect(page.locator('.board-viewport [data-ticket-id]')).toHaveCount(24)
  expect(await pageWidths(page)).toEqual({ page: 960, viewport: 960 })
  await page.reload()
  await expect(page.getByRole('region', { name: 'In Progress' }).getByText(titles[0]!, { exact: true })).toBeVisible()
  await page.goto(`${work}?layout=table`)
  await expect(page.locator('tr[data-ticket-id]')).toHaveCount(24)
  await expect(page.locator('tr[data-ticket-id]').filter({ hasText: titles[0]! })).toBeVisible()
  expect(await pageWidths(page)).toEqual({ page: 960, viewport: 960 })
})

test('200 percent text and a coarse pointer keep ticket actions and controls reachable', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const { api, workspaceId } = await openWorkspace(page)
  const project = await api.createProject(workspaceId, qaName('zoom'))
  const ticket = await api.createTicket(project.id, 'Ticket actions at 200 percent text')
  await page.goto(`/w/${workspaceId}/projects/${project.id}?panel=ticket:${ticket.id}`)
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await expect(page.getByRole('button', { name: 'More actions' })).toBeVisible()
  expect(await pageWidths(page)).toEqual({ page: await page.evaluate(() => innerWidth), viewport: await page.evaluate(() => innerWidth) })
  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  try {
    const touchPage = await context.newPage()
    await logIn(touchPage, accountA.email)
    await touchPage.goto(`/w/${workspaceId}/projects/${project.id}?panel=ticket:${ticket.id}`)
    expect(await touchPage.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
    const trigger = touchPage.getByRole('button', { name: 'More actions' })
    await expect(trigger).toBeVisible()
  expect(await trigger.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
    await trigger.tap()
    const moreActions = touchPage.getByRole('dialog', { name: 'More actions' })
    const copy = moreActions.getByRole('button', { name: 'Copy' })
    await expect(copy).toBeVisible()
    await copy.tap()
    await expect(touchPage.getByRole('dialog')).toBeVisible()
    await expect(touchPage.getByLabel('Target Project')).toBeVisible()
  } finally {
    await context.close()
  }
})

test('Ticket field policy supports Cancel, server-error recovery and a single double-click save', async ({ page, allowProblem }) => {
  await page.setViewportSize({ width: 1366, height: 600 })
  const { api, workspaceId, base } = await openWorkspace(page)
  const settingsUrl = `${base}/settings/admin/ticketFields`
  const fieldSettingsPath = `/v1/workspaces/${workspaceId}/ticket-field-settings`
  const original = await (await api.request.get(fieldSettingsPath)).json() as { version: number; groups: Array<{ key: string; fields: Array<{ key: string; visible: boolean }> }> }
  const restore = async () => {
    const latest = await (await api.request.get(fieldSettingsPath)).json() as { version: number }
    const response = await api.request.put(fieldSettingsPath, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { expectedVersion: latest.version, groups: original.groups.map((group) => ({ key: group.key, fields: group.fields.map(({ key, visible }) => ({ key, visible })) })) },
    })
    expect(response.ok(), await response.text()).toBe(true)
  }
  try {
  await page.goto(settingsUrl)
  const requester = page.getByRole('checkbox', { name: 'Show Requester' })
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const discard = page.getByRole('button', { name: 'Discard changes' })
  await expect(requester).toBeChecked()
  await requester.uncheck()
  await expect(save).toBeEnabled()
  await discard.click()
  await expect(requester).toBeChecked()
  expect((await (await api.request.get(fieldSettingsPath)).json() as { groups: Array<{ fields: Array<{ key: string; visible: boolean }> }> }).groups.flatMap((group) => group.fields).find((field) => field.key === 'requester')?.visible).toBe(true)

  await requester.uncheck()
  let failedSaveCount = 0
  allowProblem(/500 PUT .*ticket-field-settings/)
  allowProblem(/Failed to load resource: the server responded with a status of 500/)
  await page.route(`**${fieldSettingsPath}`, async (route) => {
    if (route.request().method() === 'PUT') {
      failedSaveCount += 1
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'temporary_error', message: 'temporary error' }) })
    } else await route.fallback()
  })
  await save.click()
  await expect(page.getByRole('alert')).toBeVisible()
  expect(failedSaveCount).toBe(1)
  expect((await (await api.request.get(fieldSettingsPath)).json() as { groups: Array<{ fields: Array<{ key: string; visible: boolean }> }> }).groups.flatMap((group) => group.fields).find((field) => field.key === 'requester')?.visible).toBe(true)
  await page.unroute(`**${fieldSettingsPath}`)

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let successfulSaveCount = 0
  await page.route(`**${fieldSettingsPath}`, async (route) => {
    if (route.request().method() === 'PUT') {
      successfulSaveCount += 1
      await gate
    }
    await route.fallback()
  })
  const doubleClick = save.dblclick()
  await expect(save).toBeDisabled()
  expect(successfulSaveCount).toBe(1)
  release()
  await doubleClick
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
  expect(successfulSaveCount).toBe(1)
  const stored = await (await api.request.get(fieldSettingsPath)).json() as { groups: Array<{ fields: Array<{ key: string; visible: boolean }> }> }
  expect(stored.groups.flatMap((group) => group.fields).find((field) => field.key === 'requester')?.visible).toBe(false)
  } finally {
    await restore()
  }
})
