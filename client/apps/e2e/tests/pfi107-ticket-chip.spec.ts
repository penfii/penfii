import { randomUUID } from 'node:crypto'
import { request as playwrightRequest, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-107: a Ticket chip in a channel, DM or thread opens the Ticket detail over the conversation (a side panel where there
 * is room, the overlay below that, full screen on a phone). The conversation, its thread, its drafts and its place stay.
 * "Open in project" is the only way to the Project.
 */
const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function say(request: APIRequestContext, conversationId: string, bodyMd: string, threadRootId: string | null = null) {
  const sent = await request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  return (await sent.json()) as { id: string }
}

/** The Ticket reference the editor writes (CONTRACT 2.2); a pasted address stays a plain link, never a chip. */
const ticketRef = (ticketId: string) => `[ticket](penfii:ticket/${ticketId})`
/**
 * Clicks a Ticket chip once the message list has stopped changing: a chip is drawn first as a placeholder and replaced by the link when
 * its Ticket has been read, and a live update can replace it again, so a click made while that happens can be lost (seen in Firefox).
 */
async function clickChip(page: Page, chip: Locator) {
  await expect(chip.first()).toHaveAttribute('data-ref-state', 'ok')
  await page.waitForLoadState('networkidle')
  await chip.first().click()
}
const mainColumn = (page: Page) => page.locator('.conversation > .column:not(.thread-column)')
const panel = (page: Page) => page.locator('aside.ticket-panel')

async function setup(request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-chip ${tag}`)
  const ticket = await api.createTicket(project.id, `Chip ticket ${tag}`)
  const channel = await api.createChannel(workspaceId, `e2e-chip-${tag}`)
  return { workspaceId, project, ticket, channel, tag }
}

test('a chip in a channel opens the Ticket beside the conversation; Esc, Back and the draft behave', async ({ page, request }) => {
  const { workspaceId, project, ticket, channel, tag } = await setup(request)
  await say(request, channel.conversationId, `see ${ticketRef(ticket.id)} ${tag}`)
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const box = mainColumn(page).getByRole('textbox', { name: 'Write a message' })
  await box.fill(`half written ${tag}`)
  const chip = mainColumn(page).locator('a.link-chip-ticket')
  await expect(chip).toContainText(`Chip ticket ${tag}`)
  await chip.focus()
  await page.keyboard.press('Enter')
  // Still the conversation, now with the Ticket beside it, in reading state.
  await expect(panel(page)).toBeVisible()
  await expect(panel(page)).toContainText(`Chip ticket ${tag}`)
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/c/${channel.conversationId}\\?panel=ticket`))
  await expect(chip).toBeVisible()
  await expect(box).toHaveValue(`half written ${tag}`)
  await expect(panel(page).getByRole('link', { name: 'Open in project' })).toBeVisible()
  // Esc closes the Ticket and gives the focus back to the chip.
  await panel(page).getByRole('heading', { level: 2 }).first().focus()
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
  await expect(chip).toBeFocused()
  await expect(box).toHaveValue(`half written ${tag}`)
  // Back closes it too.
  await chip.click()
  await expect(panel(page)).toBeVisible()
  await page.goBack()
  await expect(panel(page)).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}$`))
  // Only "Open in project" goes to the Project.
  await chip.click()
  await panel(page).getByRole('link', { name: 'Open in project' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/work\\?panel=ticket`))
})

test('a chip in a thread opens the Ticket above the thread and closing it leaves the thread open', async ({ page, request }) => {
  const { workspaceId, ticket, channel, tag } = await setup(request)
  const root = await say(request, channel.conversationId, `root ${tag}`)
  await say(request, channel.conversationId, `reply ${ticketRef(ticket.id)}`, root.id)
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}/t/${root.id}`)
  const thread = page.locator('.thread-column')
  const reply = thread.getByRole('textbox').last()
  await reply.fill(`thread draft ${tag}`)
  await clickChip(page, thread.locator('a.link-chip-ticket'))
  await expect(panel(page)).toContainText(`Chip ticket ${tag}`)
  await expect(page).toHaveURL(new RegExp(`/t/${root.id}\\?panel=ticket`))
  await expect(thread).toBeVisible()
  await panel(page).getByRole('button', { name: 'Close' }).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(thread).toBeVisible()
  await expect(reply).toHaveValue(`thread draft ${tag}`)
  await expect(page).toHaveURL(new RegExp(`/t/${root.id}$`))
})

test('narrow window: the overlay; phone: full screen and Back returns to the conversation; resizing keeps the Ticket and the draft', async ({ page, request }) => {
  const { workspaceId, ticket, channel, tag } = await setup(request)
  await say(request, channel.conversationId, `see ${ticketRef(ticket.id)}`)
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1100, height: 800 })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const box = page.getByRole('textbox', { name: 'Write a message' }).first()
  await box.fill(`draft ${tag}`)
  await clickChip(page, page.locator('a.link-chip-ticket'))
  await expect(panel(page)).toContainText(`Chip ticket ${tag}`)
  // Resize while it is open: the Ticket and the draft stay (phone width, then wide again).
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(panel(page)).toBeVisible()
  await expect(panel(page)).toContainText(`Chip ticket ${tag}`)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(panel(page)).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goBack()
  await expect(panel(page)).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Write a message' }).first()).toHaveValue(`draft ${tag}`)
  await page.setViewportSize({ width: 320, height: 640 })
  await clickChip(page, page.locator('a.link-chip-ticket'))
  await expect(panel(page)).toBeVisible()
  const fits = await panel(page).evaluate((element) => { const rect = element.getBoundingClientRect(); return rect.left >= 0 && rect.right <= window.innerWidth + 1 })
  expect(fits).toBe(true)
  await page.goBack()
  await expect(panel(page)).toHaveCount(0)
})

test('a Ticket that cannot be read: a direct address shows one generic notice and closes to the conversation', async ({ page, request, expectProblem, allowProblem }) => {
  // The page asks for a Ticket that is not there: the server's 404 (and the browser's line about it) is the thing under test.
  expectProblem(/404 GET .*\/v1\/tickets\//)
  allowProblem(/Failed to load resource.*404|404 \(Not Found\)/) // Chromium and WebKit also write a console line; Firefox does not
  const { workspaceId, project, channel } = await setup(request)
  const missing = randomUUID()
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  // A message cannot even be written with a reference the writer cannot read, so the address is entered directly.
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}?panel=ticket:${missing}`)
  const notice = panel(page).getByRole('alert')
  await expect(notice).toContainText("Can't open this ticket")
  await expect(panel(page).getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(panel(page)).not.toContainText(project.id)
  await panel(page).getByRole('button', { name: 'Back to the previous screen' }).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}$`))
})

test('a Ticket whose access is taken away while its panel is open shows the generic notice, never loads forever, and closes to the conversation', async ({ page, request, expectProblem, allowProblem }) => {
  // The panel's next read of the Ticket is refused (403 or 404): that answer is the thing under test.
  expectProblem(/40[34] GET .*\/v1\/tickets\//)
  allowProblem(/Failed to load resource.*40[34]|40[34] \((Forbidden|Not Found)\)/)
  // Other reads the open screen makes about the same Project are refused the same way once the access is gone (which of them
  // still runs before the panel shows its notice depends on the engine): they are refusals of the revoked access, not defects.
  allowProblem(/40[34] GET .*\/v1\/projects\/[0-9a-f-]+\/pins/)
  const { workspaceId, project, ticket, channel, tag } = await setup(request)
  const owner = await apiAs(request, accountA.email)
  const person = await owner.newPerson(workspaceId, 'chip-revoked')
  const own = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080', ignoreHTTPSErrors: true })
  let personId: string
  try { personId = (await (await apiAs(own, person.email)).me()).id } finally { await own.dispose() }
  const granted = await request.put(`/v1/projects/${project.id}/grants/${personId}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { role: 'EDITOR' } })
  expect(granted.ok(), await granted.text()).toBe(true)
  await say(request, channel.conversationId, `Please look at ${ticketRef(ticket.id)} ${tag}`)

  await logIn(page, person.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await clickChip(page, mainColumn(page).locator('a.link-chip-ticket'))
  await expect(panel(page)).toContainText(`Chip ticket ${tag}`)

  // The project admin takes the person's access away while the panel is open.
  const removed = await request.delete(`/v1/projects/${project.id}/grants/${personId}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() } })
  expect(removed.ok(), await removed.text()).toBe(true)
  const notice = panel(page).getByRole('alert')
  await expect(notice).toContainText("Can't open this ticket")
  await expect(panel(page).getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(panel(page)).not.toContainText(`Chip ticket ${tag}`)
  await expect(panel(page)).not.toContainText(ticket.key)
  await expect(panel(page)).not.toContainText(project.id)
  await expect(panel(page).locator('[aria-busy="true"]')).toHaveCount(0)
  await panel(page).getByRole('button', { name: 'Back to the previous screen' }).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}$`))
})

/** Every control of the Ticket header is fully inside it, none is cut off and no two overlap (the key here is a long one). */
async function headerFits(page: Page) {
  const head = panel(page).locator('header.ticket-panel-head')
  await expect(head).toBeVisible()
  const result = await head.evaluate((header) => {
    const frame = header.getBoundingClientRect()
    const items = [...header.querySelectorAll<HTMLElement>('.kind-chip, button, a, .state-chip')]
      .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('.visually-hidden'))
      .map((el) => ({ name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30), box: el.getBoundingClientRect(), cut: el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible' }))
    const outside = items.filter(({ box }) => box.left < frame.left - 0.5 || box.right > frame.right + 0.5).map((i) => i.name)
    const overlaps: string[] = []
    items.forEach((a, i) => items.slice(i + 1).forEach((b) => {
      const w = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left)
      const h = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top)
      if (w > 1 && h > 1) overlaps.push(`${a.name} / ${b.name}`)
    }))
    return { count: items.length, outside, overlaps, cut: items.filter((i) => i.cut).map((i) => i.name), noPageScroll: document.documentElement.scrollWidth <= innerWidth }
  })
  expect(result.count).toBeGreaterThan(3)
  expect(result).toMatchObject({ outside: [], overlaps: [], cut: [], noPageScroll: true })
  const state = head.getByRole('button', { name: /^Change state: / })
  await expect(state).toBeVisible()
  // The State chip shows its whole name (not "T" for Todo).
  expect(await state.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const link = head.getByRole('link', { name: 'Open in project' })
  if (await link.count()) {
    const [a, b] = [(await state.boundingBox())!, (await link.boundingBox())!]
    expect(a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1, 'State chip and Open in project must not overlap').toBe(true)
  }
}

test('the Ticket header keeps its key, type, state and every button fully visible at 1440, at the narrowest panel and at 390', async ({ page, request }) => {
  const { workspaceId, ticket, channel, tag } = await setup(request)
  await say(request, channel.conversationId, `see ${ticketRef(ticket.id)} ${tag}`)
  await logIn(page, accountA.email)
  const openChip = async () => {
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    await clickChip(page, mainColumn(page).locator('a.link-chip-ticket'))
    await expect(panel(page)).toContainText(`Chip ticket ${tag}`)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await openChip()
  await headerFits(page)
  // The narrowest width a panel is opened at (the thread's floor).
  await page.evaluate(() => localStorage.setItem('penfii.ticketPanelWidth', '280'))
  await openChip()
  expect((await panel(page).boundingBox())!.width).toBeLessThan(300)
  await headerFits(page)
  await page.evaluate(() => localStorage.removeItem('penfii.ticketPanelWidth'))
  await page.setViewportSize({ width: 390, height: 844 })
  await openChip()
  await headerFits(page)
})
