import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'
import { expectReachableByScrolling, fitScaledWindow, pageSideways, scaleFacts, scaledProject } from '../support/scaled'
import { expect, test } from '../support/test'

/**
 * PFI-115 / PFI-107: a Ticket chip in a channel or thread, opened in a browser at a 200 % and a 400 % scale (the projects
 * `*-zoom200` / `*-zoom400`; Chromium and Firefox are started at a real device-pixel scale, WebKit gets the same CSS size and
 * device pixel ratio from its context, a substitute for a zoomed window). The Ticket opens over the conversation, every control
 * stays inside the window and reachable, Esc / Close / Back return to the conversation with the chip focused and the draft kept.
 */
const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function say(request: APIRequestContext, conversationId: string, bodyMd: string, threadRootId: string | null = null) {
  const sent = await request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  return (await sent.json()) as { id: string }
}

const panel = (page: Page) => page.locator('aside.ticket-panel')
/** The way out of the Ticket that is shown at this width: the Close icon beside a conversation, "Back" where it is a whole screen. */
const dismiss = (page: Page) => panel(page).locator('button.panel-close:visible, button.panel-back:visible').first()

async function setup(request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-zoom ${tag}`)
  const ticket = await api.createTicket(project.id, `Zoom ticket ${tag}`, `Description ${tag}`)
  const channel = await api.createChannel(workspaceId, `e2e-zoom-${tag}`)
  return { workspaceId, project, ticket, channel, tag }
}

/** Every named control of the open Ticket is inside the window and not covered; nothing makes the page scroll sideways. */
async function ticketFits(page: Page) {
  const box = (await panel(page).boundingBox())!
  const win = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  expect(box.x, 'panel left edge').toBeGreaterThanOrEqual(-1)
  expect(box.x + box.width, 'panel right edge').toBeLessThanOrEqual(win.w + 1)
  await expectReachable(dismiss(page))
  await expectReachableByScrolling(panel(page).getByRole('link', { name: 'Open in project' }))  // the last thing of the detail on a phone
  const sideways = await pageSideways(page)
  expect(sideways.page, 'the page itself does not scroll sideways').toBeLessThanOrEqual(sideways.window)
}

test.beforeEach(async ({}, info) => {
  const { real, scale, engine } = scaledProject(info)
  info.annotations.push({ type: 'scaling', description: real ? `${engine} started at a real device-pixel scale of ${scale}` : `${engine}: SUBSTITUTE (CSS viewport ${1280 / scale}x${720 / scale} + DPR ${scale} from the context, not a zoomed window)` })
})

test('a chip in a channel: Ticket, edit, Esc, Close and Back keep the conversation, the chip focus and the draft', async ({ page, request }, info) => {
  const { scale } = scaledProject(info)
  const { workspaceId, ticket, channel, tag } = await setup(request)
  await say(request, channel.conversationId, `see [ticket](penfii:ticket/${ticket.id}) ${tag}`)
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const facts = await scaleFacts(page)
  expect(facts.innerWidth).toBe(1280 / scale)
  expect(facts.innerHeight).toBe(scale === 4 ? 256 : 720 / scale)
  expect(facts.devicePixelRatio).toBe(scale)
  const box = page.getByRole('textbox', { name: 'Write a message' }).first()
  await box.fill(`half written ${tag}`)
  const chip = page.locator('.conversation a.link-chip-ticket').first()
  await expect(chip).toContainText(`Zoom ticket ${tag}`)
  await chip.focus()
  await page.keyboard.press('Enter')
  await expect(panel(page)).toContainText(`Zoom ticket ${tag}`)
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}\\?panel=ticket`))
  await page.screenshot({ path: info.outputPath(`pfi115-107-open-${info.project.name}.png`) })
  await ticketFits(page)

  // Reading -> editing: Save and Cancel are reachable, Cancel leaves the Ticket open and unchanged.
  await panel(page).getByRole('button', { name: 'Edit description', exact: true }).click()
  // The editor takes the focus, and WebKit scrolls to its caret a frame later: a scroll of the test's made before that is undone.
  await expect(panel(page).locator('textarea:focus')).toHaveCount(1)
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  // The editor's Save, which shows the word: the panel's bar has an icon button of the same name (keep for later).
  await expectReachableByScrolling(panel(page).getByRole('button', { name: 'Save', exact: true }).filter({ hasText: 'Save' }))
  await expectReachableByScrolling(panel(page).getByRole('button', { name: 'Cancel edit', exact: true }))
  await page.screenshot({ path: info.outputPath(`pfi115-107-edit-${info.project.name}.png`) })
  await panel(page).getByRole('button', { name: 'Cancel edit', exact: true }).click()
  await expect(panel(page)).toContainText(`Description ${tag}`)

  // Esc closes the Ticket and the chip has the focus again; the draft is still there.
  await panel(page).getByRole('heading', { level: 2 }).first().focus()
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
  await expect(chip).toBeFocused()
  await expect(box).toHaveValue(`half written ${tag}`)
  // Close button, then Back.
  await chip.click()
  await dismiss(page).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}$`))
  await chip.click()
  await expect(panel(page)).toBeVisible()
  await page.goBack()
  await expect(panel(page)).toHaveCount(0)
  await expect(box).toHaveValue(`half written ${tag}`)
  // Only "Open in project" goes to the Project.
  await chip.click()
  await panel(page).getByRole('link', { name: 'Open in project' }).click()
  await expect(page).toHaveURL(/\/projects\/[^/]+\/work\?panel=ticket/)
})

test('a chip in a thread opens the Ticket above the thread; closing it returns to the thread with the draft', async ({ page, request }, info) => {
  const { workspaceId, ticket, channel, tag } = await setup(request)
  const root = await say(request, channel.conversationId, `root ${tag}`)
  await say(request, channel.conversationId, `reply [ticket](penfii:ticket/${ticket.id})`, root.id)
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}/t/${root.id}`)
  const thread = page.locator('.thread-column')
  const reply = thread.getByRole('textbox').last()
  await reply.fill(`thread draft ${tag}`)
  const chip = thread.locator('a.link-chip-ticket')
  await chip.click()
  await expect(panel(page)).toContainText(`Zoom ticket ${tag}`)
  await expect(page).toHaveURL(new RegExp(`/t/${root.id}\\?panel=ticket`))
  await page.screenshot({ path: info.outputPath(`pfi115-107-thread-${info.project.name}.png`) })
  await ticketFits(page)
  await dismiss(page).click()
  await expect(panel(page)).toHaveCount(0)
  await expect(thread).toBeVisible()
  await expect(reply).toHaveValue(`thread draft ${tag}`)
  await expect(page).toHaveURL(new RegExp(`/t/${root.id}$`))
})
