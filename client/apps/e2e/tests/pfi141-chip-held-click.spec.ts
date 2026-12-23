import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page, Route } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-141: a Ticket chip is one link from the first moment, while its Ticket is still being read. A click or Enter made
 * before the read is back is kept and opens the panel once, when the title is in; it is dropped when the reader pressed Esc
 * or went to another page meanwhile. The read is held here by answering `references/resolve` by hand, so the order is
 * decided by the test and not by how fast the machine or the engine is.
 */
const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function say(request: APIRequestContext, conversationId: string, bodyMd: string) {
  const sent = await request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId: null, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
}

/** Holds every read of a reference until `release()`; the held request is then sent on to the server unchanged. */
async function holdReads(page: Page) {
  let open: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { open = resolve })
  const held: Route[] = []
  await page.route('**/v1/workspaces/*/references/resolve', async (route) => {
    held.push(route)
    await gate
    await route.continue()
  })
  return { held, release: () => open() }
}

/** Holds the page's own scripts requested from now on (the code of the next page) until `release()`. */
async function holdScripts(page: Page) {
  let open: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { open = resolve })
  const held: Route[] = []
  await page.route('**/assets/*.js', async (route) => {
    held.push(route)
    await gate
    await route.continue()
  })
  return { held, release: () => open() }
}

async function setup(request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-held ${tag}`)
  const ticket = await api.createTicket(project.id, `Held ticket ${tag}`)
  const channel = await api.createChannel(workspaceId, `e2e-held-${tag}`)
  await say(request, channel.conversationId, `see [ticket](penfii:ticket/${ticket.id}) ${tag}`)
  return { workspaceId, ticket, channel, tag }
}

const panel = (page: Page) => page.locator('aside.ticket-panel')
const chip = (page: Page) => page.locator('.conversation a.link-chip-ticket').first()

/**
 * Opens the channel and waits until its rows are where they stay. A channel opens as unread, under a header that says so; the
 * automatic read takes the header away and every row moves up by more than a chip's height, so that a press made across that
 * moment reaches no chip (as in v0.7.0).
 */
async function openSettled(page: Page, workspaceId: string, conversationId: string) {
  const read = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/v1/conversations/${conversationId}/read`)
  await page.goto(`/w/${workspaceId}/c/${conversationId}`)
  expect((await read).ok()).toBe(true)
  await expect(chip(page)).toBeVisible()
  await expect(page.locator('.transcript > .transcript-head')).toHaveCount(0)
}

for (const how of ['click', 'Enter'] as const) {
  test(`a ${how} on a chip whose Ticket is still being read opens the panel once, when the read is back`, async ({ page, request }) => {
    const { workspaceId, channel, tag } = await setup(request)
    await logIn(page, accountA.email)
    await page.setViewportSize({ width: 1440, height: 900 })
    const reads = await holdReads(page)
    await openSettled(page, workspaceId, channel.conversationId)
    // The chip is a link already, busy, with its placeholder look; nothing is added around it.
    await expect(chip(page)).toHaveAttribute('data-ref-state', 'loading')
    await expect(chip(page)).toHaveAttribute('aria-busy', 'true')
    await expect.poll(() => reads.held.length).toBeGreaterThan(0)
    if (how === 'click') await chip(page).click()
    else {
      await chip(page).focus()
      await page.keyboard.press('Enter')
    }
    // Kept, not carried out: no panel and no new address yet.
    await expect(chip(page)).toHaveAttribute('data-ref-pending', 'true')
    await expect(panel(page)).toHaveCount(0)
    await expect(page).not.toHaveURL(/panel=ticket/)

    reads.release()
    await expect(panel(page)).toBeVisible()
    await expect(panel(page)).toContainText(`Held ticket ${tag}`)
    await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}\\?panel=ticket`))
    // Once: a second panel does not open, and the address holds one panel.
    await expect(panel(page)).toHaveCount(1)
    expect(page.url().match(/panel=ticket/g)).toHaveLength(1)
    // The Ticket is in, so the chip is the finished link and Esc brings the focus back to it.
    await expect(chip(page)).toHaveAttribute('data-ref-state', 'ok')
    await page.keyboard.press('Escape')
    await expect(panel(page)).toHaveCount(0)
    await expect(chip(page)).toBeFocused()
  })
}

test('Esc before the read is back drops the kept click: the panel does not open afterwards', async ({ page, request }) => {
  const { workspaceId, channel } = await setup(request)
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  const reads = await holdReads(page)
  await openSettled(page, workspaceId, channel.conversationId)
  await expect.poll(() => reads.held.length).toBeGreaterThan(0)
  await chip(page).click()
  await expect(chip(page)).toHaveAttribute('data-ref-pending', 'true')
  await page.keyboard.press('Escape')
  await expect(chip(page)).not.toHaveAttribute('data-ref-pending', 'true')
  reads.release()
  await expect(chip(page)).toHaveAttribute('data-ref-state', 'ok')
  // The late answer takes nothing over: still the conversation alone.
  await expect(panel(page)).toHaveCount(0)
  await expect(page).not.toHaveURL(/panel=ticket/)
})

test('going to another page before the read is back drops the kept click', async ({ page, request }) => {
  const { workspaceId, channel } = await setup(request)
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  const reads = await holdReads(page)
  await openSettled(page, workspaceId, channel.conversationId)
  await expect.poll(() => reads.held.length).toBeGreaterThan(0)
  await chip(page).click()
  await expect(chip(page)).toHaveAttribute('data-ref-pending', 'true')
  // The next page's code is held too: the address changes at once, but the page on screen stays the conversation (the router
  // moves in a transition) until the code is in. The read's answer is let in in that very moment, the order that decides it.
  const code = await holdScripts(page)
  // Another page, inside the app (no reload).
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Docs' }).click()
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/docs`))
  await expect.poll(() => code.held.length).toBeGreaterThan(0)
  await expect(chip(page)).toHaveAttribute('data-ref-pending', 'true')
  reads.release()
  await expect(chip(page)).toHaveAttribute('data-ref-state', 'ok')
  await expect(page).not.toHaveURL(/panel=ticket/)
  code.release()
  await expect(panel(page)).toHaveCount(0)
  // The late answer does not take the reader back: still the page they went to, with no Ticket panel.
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/docs`))
  await expect(page).not.toHaveURL(/panel=ticket/)
})
