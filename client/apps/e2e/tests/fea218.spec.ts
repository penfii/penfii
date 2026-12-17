import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request as newRequest, type APIRequestContext, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn, signedInContext } from '../support/api'

// The FEA-218 follow-ups in the real app: `@` Tickets and Docs, the Workflow entry points, a long title's save count, an old
// message opened in place, search results in a new tab, the Board without descriptions, and the tablet layouts.

const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

async function send(request: APIRequestContext, conversationId: string, bodyMd: string): Promise<{ id: string }> {
  return call(request, 'POST', `/v1/conversations/${conversationId}/messages`, { bodyMd, threadRootId: null, replyToId: null })
}

test.describe('FEA-240: @ offers Tickets and Docs', () => {
  test('a picked Ticket is sent as a reference: its title for who may open it, a neutral chip for anyone else', async ({ page, request, browser, watchPage }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const word = `zq${randomUUID().slice(0, 6)}`
    const project = await api.createProject(workspaceId, `QA refs ${word}`)
    await api.createTicket(project.id, `Fix the ${word} login`)
    const channel = await api.createChannel(workspaceId, `qa-ref-${word}`)
    const memberEmail = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
    const other = await apiAs(await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL }), memberEmail)
    await api.addChannelMember(channel.id, (await other.me()).id)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const box = page.getByRole('textbox', { name: /message/i }).last()
    await box.click()
    await box.pressSequentially(`see @${word}`)
    const tickets = page.locator('.md-menu')
    await expect(tickets).toContainText(`Fix the ${word} login`)
    // Enter chooses the row; it does not send while the list is open.
    await box.press('Enter')
    await expect(tickets).toHaveCount(0)
    await expect(page.locator('.message')).toHaveCount(0)
    await box.press('Enter')
    const chip = page.locator('.message a.link-chip-ticket').last()
    await expect(chip).toContainText(`Fix the ${word} login`)
    await expect(chip).toHaveAttribute('href', new RegExp(`/projects/${project.id}/work\\?panel=ticket:`))

    // Someone who cannot open the Project sees the same message with a neutral chip and learns nothing about it.
    const { context, page: theirs } = await signedInContext(browser, memberEmail, watchPage)
    await theirs.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const neutral = theirs.locator('.message .link-chip.is-restricted').last()
    await expect(neutral).toHaveText('Restricted')
    await expect(theirs.locator('.message').last()).not.toContainText(word)
    await expect(theirs.locator('.message a.link-chip-ticket')).toHaveCount(0)
    await context.close()
  })

  test('with nothing to choose, Enter neither sends nor picks, and Escape leaves the text', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `qa-ref-none-${randomUUID().slice(0, 6)}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const box = page.getByRole('textbox', { name: /message/i }).last()
    await box.click()
    await box.pressSequentially(`@nomatch${randomUUID().slice(0, 6)}`)
    const menu = page.locator('.md-menu')
    await expect(menu).toBeVisible()
    await expect(menu).toContainText('Nothing found.')
    await box.press('Enter')
    await expect(page.locator('.message')).toHaveCount(0)
    await box.press('Escape')
    await expect(page.locator('.md-menu')).toHaveCount(0)
    await expect(box).toContainText('@nomatch')
  })

  test('an older answer for the same query cannot replace the current Ticket description suggestions', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const word = `qa${randomUUID().slice(0, 8)}`
    const project = await api.createProject(workspaceId, `QA reference order ${word}`)
    for (let index = 1; index <= 3; index += 1) await api.createTicket(project.id, `Choice ${index} ${word}`)
    const target = await api.createTicket(project.id, `Current choice ${word}`)
    const ticket = await api.createTicket(project.id, 'Edit and pick a reference')
    let sendFirst = () => {}
    const firstResponseHeld = new Promise<void>((resolve) => { sendFirst = resolve })
    let firstSeen = false
    const isQuery = (url: string) =>
      url.includes('/references/candidates?') && new URL(url).searchParams.get('q') === word
    await page.route('**/references/candidates?*', async (route) => {
      if (firstSeen || !isQuery(route.request().url())) return route.fallback()
      firstSeen = true
      await firstResponseHeld
      await route.fulfill({ json: {
        tickets: [{ kind: 'TICKET', id: target.id, key: target.key, title: 'Old choice', restricted: false }],
        docs: [], moreTickets: false, moreDocs: false,
      } }).catch(() => undefined) // The editor can cancel the superseded request.
    })
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    await page.getByRole('button', { name: 'Edit description' }).click()
    const editor = page.locator('.description-edit textarea').first()
    await editor.click()
    try {
      await Promise.all([
        page.waitForRequest((request) => isQuery(request.url())),
        editor.pressSequentially(`@${word}`),
      ])
      await editor.pressSequentially('x')
      const menu = page.locator('.description-edit').getByRole('listbox')
      await expect(menu).toContainText('Nothing found.')
      await editor.press('Backspace')
      const current = menu.getByRole('option', { name: new RegExp(`Current choice ${word}`) })
      await expect(current).toBeVisible()
      sendFirst()
      await current.click()
      await expect(editor).toHaveValue(new RegExp(`^\\[#[^\\]]+\\]\\(penfii:ticket/${target.id}\\) $`))
      await expect(menu).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
    } finally {
      sendFirst()
    }
  })

  test('editing a description keeps the readable reference and masks a protected identifier', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const readerRequest = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
    const readerId = await (async () => {
      try {
        const reader = await apiAs(readerRequest, accountB.email)
        return (await reader.me()).id
      } finally {
        await readerRequest.dispose()
      }
    })()
    const privateProject = await api.createProject(workspaceId, `QA inaccessible ${randomUUID().slice(0, 8)}`)
    const hidden = await api.createTicket(privateProject.id, 'Protected title')
    const project = await api.createProject(workspaceId, `QA source ${randomUUID().slice(0, 8)}`)
    await call(request, 'PUT', `/v1/projects/${project.id}/grants/${readerId}`, { role: 'EDITOR' })
    const available = await api.createTicket(project.id, 'Readable title')
    const descriptionMd = `[#](penfii:ticket/${available.id}) / [#](penfii:ticket/${hidden.id})`
    const ticket = await api.createTicket(project.id, 'Mixed references', descriptionMd)
    await logIn(page, accountB.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    await page.getByRole('button', { name: 'Edit description' }).click()
    const edit = page.locator('.description-edit')
    const editor = edit.getByRole('textbox', { name: 'Description' })
    const viewerText = await editor.inputValue()
    expect(viewerText).toContain(available.id)
    expect(viewerText).toContain('penfii:restricted/')
    expect(viewerText).not.toContain(hidden.id)
    expect(viewerText).not.toContain('Protected title')
    await edit.getByRole('tab', { name: 'Preview' }).click()
    await expect(edit.getByRole('link', { name: /Readable title/ })).toBeVisible()
    await expect(edit.locator('[data-ref-kind="restricted"]')).toBeVisible()
    await edit.getByRole('tab', { name: 'Write' }).click()
    await editor.press('End')
    await page.keyboard.insertText(' and an edit')
    await editor.press('Control+Enter')
    await expect(editor).toHaveCount(0)
    expect((await api.ticket(ticket.id)).descriptionMd).toBe(`${descriptionMd} and an edit`)
  })
})

test.describe('FEA-224: the Workflow', () => {
  test('Project settings leads to the workflow editor, and its back link returns to the settings (PFI-126)', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `QA workflow ${randomUUID().slice(0, 4)}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
    await page.getByRole('link', { name: /Edit workflow/ }).click()
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/workflow$`))
    await expect(page.getByRole('tab', { name: 'States', selected: true })).toBeVisible()
    await page.getByRole('link', { name: /Back/ }).click()
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/settings$`))
    // The Board's button now opens a summary, not an editor.
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    await page.locator('.view-bar-fixed').getByRole('button', { name: 'Workflow' }).click()
    await expect(page.locator('.workflow-panel').getByRole('link', { name: /Edit workflow/ })).toBeVisible()
    await expect(page.locator('.workflow-panel').getByRole('textbox')).toHaveCount(0)
  })

  // A column's menu is 32px with a mouse and 44px on touch; these sizes are phones and tablets, so they are touched.
  for (const size of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
    test(`the Workflow button is on the first screen and each column menu is a 44px target at ${size.width}px`, async ({ browser, request, watchPage }) => {
      const api = await apiAs(request, accountA.email)
      const workspaceId = await api.workspaceId()
      const project = await api.createProject(workspaceId, `QA workflow narrow ${randomUUID().slice(0, 4)}`)
      await api.createTicket(project.id, 'One')
      const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block', viewport: size, hasTouch: true })
      const page = await context.newPage()
      watchPage(page)
      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
      const button = page.locator('.view-bar-fixed').getByRole('button', { name: 'Workflow' })
      await expect(button).toBeInViewport({ ratio: 1 })
      const menu = page.getByRole('button', { name: /^Column menu for / }).first()
      const box = (await menu.boundingBox())!
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(43.5)
      await menu.click()
      const panel = page.getByRole('menu')
      await expect(panel).toBeInViewport({ ratio: 1 })
      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
      await expect(menu).toBeFocused()
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
      await context.close()
    })
  }
})

test.describe('FEA-229: a long ticket title', () => {
  test('Escape saves nothing, Enter saves once, and the title wraps instead of being cut', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `QA title ${randomUUID().slice(0, 4)}`)
    const ticket = await api.createTicket(project.id, `A ticket title that is long enough to need more than one line in the panel ${randomUUID().slice(0, 4)}`)
    await page.setViewportSize({ width: 1280, height: 900 })
    await logIn(page, accountA.email)
    const patches: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && request.url().includes(`/v1/tickets/${ticket.id}`)) patches.push(request.url())
    })
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket%3A${ticket.id}`)
    const title = page.getByRole('textbox', { name: 'Title' })
    await expect(title).toBeVisible()
    // The title wraps, so End is only the end of a visual line in some engines: go to the end of the text.
    await title.click()
    await title.press('ControlOrMeta+End')
    await title.pressSequentially(' changed')
    await title.press('Escape')
    await expect(title).not.toHaveValue(/ changed$/)
    await title.click()
    await title.press('ControlOrMeta+End')
    await title.pressSequentially(' saved')
    await title.press('Enter')
    await expect(title).toHaveValue(/ saved$/)
    await page.locator('body').click({ position: { x: 5, y: 5 } })
    await page.waitForTimeout(500)
    expect(patches).toHaveLength(1)
    const lines = await title.evaluate((element) => Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)))
    expect(lines).toBeGreaterThanOrEqual(1)
    expect(await title.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  })
})

test.describe('FEA-234: an old message', () => {
  test('a message far back in a channel opens in place and is marked', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `qa-old-${randomUUID().slice(0, 6)}`)
    const first = await send(request, channel.conversationId, 'the very first message')
    for (let index = 0; index < 120; index++) await send(request, channel.conversationId, `filler ${index}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}?message=${first.id}`)
    const target = page.locator(`[data-message-id="${first.id}"]`)
    await expect(target).toBeVisible()
    await expect(target).toHaveClass(/message-target/)
    await expect(target).toBeInViewport()
  })
})

test.describe('FEA-232: the Board', () => {
  test('its first load carries no descriptions, and the panel still shows one', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `QA board ${randomUUID().slice(0, 4)}`)
    const ticket = await api.createTicket(project.id, 'Described', 'a description only the panel shows')
    await logIn(page, accountA.email)
    const board = page.waitForResponse((response) => response.url().endsWith(`/v1/projects/${project.id}/board`) && response.status() === 200)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    const body = await (await board).json() as { columns: Array<{ tickets: Array<Record<string, unknown>> }> }
    const cards = body.columns.flatMap((column) => column.tickets)
    expect(cards.length).toBe(1)
    expect('descriptionMd' in cards[0]).toBe(false)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket%3A${ticket.id}`)
    await expect(page.getByText('a description only the panel shows')).toBeVisible()
  })
})

test.describe('FEA-223: search results', () => {
  test('a result is a real link: a modified click opens a new tab and the search page stays', async ({ page, request, context }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const word = `srch${randomUUID().slice(0, 6)}`
    const project = await api.createProject(workspaceId, `QA search ${word}`)
    await api.createTicket(project.id, `Searchable ${word}`)
    await logIn(page, accountA.email)
    // The index catches up with the new Ticket within a few seconds.
    await expect.poll(async () => {
      await page.goto(`/w/${workspaceId}/search?q=${word}`)
      const found = page.locator(`a[href*="/work"]`, { hasText: `Searchable ${word}` })
      await found.first().waitFor({ timeout: 8_000 }).catch(() => undefined)
      return found.count()
    }, { timeout: 45_000 }).toBeGreaterThan(0)
    const result = page.locator(`a[href*="/work"]`, { hasText: `Searchable ${word}` }).first()
    await expect(result).toHaveAttribute('href', /\/w\//)
    const opened = context.waitForEvent('page')
    await result.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    const tab = await opened
    await tab.waitForLoadState()
    expect(tab.url()).toContain(`/projects/${project.id}/work`)
    await expect(page).toHaveURL(new RegExp(`/search\\?q=${word}`))
    await tab.close()
  })
})

async function noSideScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
}

test.describe('FEA-227 and FEA-228: tablets', () => {
  test('the rail profile and Workspace menus open inside the window at 1024x768 and Escape gives focus back', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await logIn(page, accountA.email)
    const profileTrigger = page.locator('.rail button.user-button')
    await profileTrigger.click()
    const profileMenu = page.getByRole('menu', { name: accountA.name })
    await expect(profileMenu).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(profileMenu).toHaveCount(0)
    await expect(profileTrigger).toBeFocused()

    const workspaceTrigger = page.locator('.rail button.brand-mark')
    await workspaceTrigger.click()
    const workspaceMenu = page.locator('.rail-mark .popover-panel')
    await expect(workspaceMenu).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(workspaceMenu).toHaveCount(0)
    await expect(workspaceTrigger).toBeFocused()
    await noSideScroll(page)
  })

  // The sizes the defect was seen at (the menu began at the window's right edge), a desktop size, and a window too short
  // for the whole menu: every item can be reached and is what a click would land on, and the page gains no side scroll.
  for (const [width, height] of [[735, 1301], [768, 1024], [820, 1180], [900, 768], [1440, 900], [900, 360]] as const) {
    test(`every profile menu item can be reached at ${String(width)}x${String(height)}`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      await logIn(page, accountA.email)
      const trigger = page.locator('.rail button.user-button')
      await trigger.click()
      const menu = page.getByRole('menu', { name: accountA.name })
      const box = await menu.boundingBox()
      expect(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height).toBe(true)
      const items = menu.getByRole('menuitem')
      expect(await items.count()).toBeGreaterThanOrEqual(6)
      for (let index = 0; index < (await items.count()); index += 1) {
        const item = items.nth(index)
        await item.scrollIntoViewIfNeeded()
        await expect(item).toBeInViewport({ ratio: 1 })
        await item.click({ trial: true })
      }
      await noSideScroll(page)
      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
      await expect(trigger).toBeFocused()
      await noSideScroll(page)
      if (height === 360) {
        await trigger.click()
        await menu.getByRole('menuitem', { name: 'My profile' }).click()
        await expect(page).toHaveURL(/\/settings$/)
      }
    })
  }

  test('the Docs list folds behind its bar at 768x1024 so a page starts near the top', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const doc = await api.createDoc(workspaceId, `QA fold ${randomUUID().slice(0, 4)}`)
    await page.setViewportSize({ width: 768, height: 1024 })
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    const heading = page.locator('.doc-page').first()
    await expect(heading).toBeVisible()
    const top = await heading.evaluate((element) => element.getBoundingClientRect().top)
    expect(top).toBeLessThan(260)
    await noSideScroll(page)
  })

  test('the Docs list can be opened, used and closed in a short landscape window', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const title = `QA short window ${randomUUID().slice(0, 8)}`
    const doc = await api.createDoc(workspaceId, title)
    await page.setViewportSize({ width: 900, height: 250 })
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    const nav = page.locator('#workspace-nav')
    const toggle = nav.getByRole('button', { name: /^Documents:/ })
    await toggle.click()
    const search = nav.getByRole('textbox', { name: 'Search documents' })
    await expect(search).toBeInViewport({ ratio: 1 })
    await search.fill(title)
    await page.setViewportSize({ width: 900, height: 144 })
    await expect(nav).toHaveAttribute('data-nav-overlay', '')
    const result = nav.getByRole('link', { name: new RegExp(title) })
    await result.scrollIntoViewIfNeeded()
    await expect(result).toBeInViewport({ ratio: 1 })
    await search.press('Escape')
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(search).toHaveValue(title)
    await toggle.click()
    await page.setViewportSize({ width: 900, height: 250 })
    await expect(page.locator('.doc-page').first()).toBeInViewport()
  })
})

test('FEA-238: retry a thread notice after its response is lost without duplicating the Ticket or notice', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const suffix = randomUUID().slice(0, 8)
  const project = await api.createProject(workspaceId, `QA origin ${suffix}`)
  const channel = await api.createChannel(workspaceId, `qa-origin-${suffix}`)
  const title = `Create work from ${suffix}`
  const original = await send(request, channel.conversationId, title)
  const messagesPath = `/v1/conversations/${channel.conversationId}/messages`
  const noticeKeys: Array<string | undefined> = []
  allowProblem(new RegExp(`503 POST .*${messagesPath}$`))
  allowProblem(/console.error: Failed to load resource.*503/)
  await page.route(`**${messagesPath}`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    noticeKeys.push(route.request().headers()['idempotency-key'])
    if (noticeKeys.length > 1) return route.fallback()
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    await route.fulfill({ status: 503, body: '' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const message = page.locator(`.message[data-message-id="${original.id}"]`)
  await message.hover()
  await message.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Create work' }).click()
  const create = page.getByRole('complementary', { name: 'Create ticket' })
  await create.getByLabel('Choose the Project for the Ticket').selectOption(project.id)
  await create.getByRole('button', { name: 'Continue' }).click()
  await expect(create.getByLabel('Title *')).toHaveValue(title)
  await create.getByRole('button', { name: 'Create', exact: true }).click()
  const retry = page.getByRole('button', { name: 'Retry thread notice' })
  await expect(retry).toBeVisible()
  await retry.click()
  await expect(page.getByText('Notice posted to the thread.')).toBeVisible()
  expect(noticeKeys).toEqual([expect.any(String), noticeKeys[0]])
  const tickets = (await api.board(project.id)).columns.flatMap(({ tickets }) => tickets)
  expect(tickets.filter((ticket) => ticket.title === title)).toHaveLength(1)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}/t/${original.id}`)
  await expect(page.getByText('A work Ticket was created from this conversation.', { exact: false })).toHaveCount(1)
})

test('FEA-221: a failed attachment check gives a retry that starts a real download', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `QA download ${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`)
  const create = page.getByRole('complementary', { name: 'Create ticket' })
  const contents = 'E2E attachment content'
  await create.getByLabel('Title *').fill('Download an attachment')
  await create.locator('.attachment-actions input[type=file]').setInputFiles({ name: 'qa.txt', mimeType: 'text/plain', buffer: Buffer.from(contents) })
  await create.getByRole('button', { name: 'Create', exact: true }).click()
  const link = page.getByRole('link', { name: 'Download: qa.txt' })
  await expect(link).toBeVisible()
  const href = await link.getAttribute('href')
  expect(href).toMatch(/^\/v1\/attachments\//)
  let initialCheckFailed = false
  allowProblem(new RegExp(`503 GET .*${href}$`))
  allowProblem(/console.error: Failed to load resource.*503/)
  await page.route(`**${href}`, async (route) => {
    if (initialCheckFailed || route.request().headers().range !== 'bytes=0-0') return route.fallback()
    initialCheckFailed = true
    await route.fulfill({ status: 503, body: '' })
  })
  await link.click()
  await expect(page.getByText(/the download did not start/i)).toBeVisible()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Try again', exact: true }).click(),
  ])
  expect(await download.failure()).toBeNull()
  expect(download.suggestedFilename()).toBe('qa.txt')
  expect(await readFile(await download.path(), 'utf8')).toBe(contents)
})
