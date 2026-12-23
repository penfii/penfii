import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'

// PFI-222: a message moves the unread badges, the DM rows and the tab title without the Space being read again, and what
// the screen then shows is what it shows when loaded again.

async function post(request: APIRequestContext, path: string, data: unknown): Promise<Record<string, unknown>> {
  const response = await request.post(path, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  expect(response.ok(), await response.text()).toBe(true)
  return (await response.json()) as Record<string, unknown>
}

const send = (request: APIRequestContext, conversationId: string, bodyMd: string) =>
  post(request, `/v1/conversations/${conversationId}/messages`, { bodyMd, threadRootId: null, replyToId: null })

/** The conversation rows of the side list, as they read. */
const rows = (page: Page) => page.locator('.channel-row, .conv-row').allInnerTexts()

test('messages move the badges, the DM rows and the title without the Space being read again', async ({ page, browser, request }) => {
  test.setTimeout(180_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const me = await owner.me()
  const person = await owner.newPerson(workspaceId, 'counts')
  const otherContext = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const writer = await apiAs(otherContext.request, person.email)
    const channel = await owner.createChannel(workspaceId, `e2e-counts-${randomUUID().slice(0, 8)}`)
    await owner.addChannelMember(channel.id, (await writer.me()).id)

    let spaceReads = 0
    page.on('request', (sent) => {
      if (sent.method() === 'GET' && new URL(sent.url()).pathname === `/v1/workspaces/${workspaceId}/space`) spaceReads += 1
    })
    await logIn(page, accountA.email)
    const ready = userSocketReady(page)
    await page.goto(`/w/${workspaceId}/chat`)
    await ready
    const channelRow = page.locator('.channel-row, .conv-row', { hasText: channel.name }).first()
    const dmRow = page.locator('.channel-row, .conv-row', { hasText: person.name }).first()
    // The channel itself is not asked for yet: with nothing unread, a long side list folds it away.
    await page.waitForLoadState('networkidle')

    // A DM of somebody new: the Space is read at its first message, since the side list does not hold it yet.
    const dm = await post(otherContext.request, `/v1/workspaces/${workspaceId}/dms`, { userIds: [me.id, (await writer.me()).id] })
    await send(otherContext.request, String(dm.id), 'the first words')
    await expect(dmRow).toContainText('the first words')
    await expect(dmRow.locator('.unread-count')).toHaveText('1')
    await page.waitForLoadState('networkidle')

    // From the Projects screen, where only the tab title shows Chat's unread messages.
    const unreadInTitle = async () => Number(/^\((\d+)\)/.exec(await page.title())?.[1] ?? 0)
    const readyAgain = userSocketReady(page)
    await page.goto(`/w/${workspaceId}/projects`)
    await readyAgain
    await expect.poll(unreadInTitle).toBeGreaterThan(0)
    await page.waitForLoadState('networkidle')
    const before = await unreadInTitle()
    spaceReads = 0
    for (let n = 1; n <= 5; n += 1) await send(otherContext.request, channel.conversationId, `channel ${n}`)
    for (let n = 1; n <= 3; n += 1) await send(otherContext.request, String(dm.id), `direct ${n}`)
    await expect.poll(unreadInTitle).toBe(before + 8)
    expect(spaceReads, 'the Space, for eight messages').toBe(0)

    await page.getByRole('link', { name: /^Chat/ }).first().click()
    await expect(channelRow.locator('.unread-count')).toHaveText('5')
    await expect(dmRow.locator('.unread-count')).toHaveText('4')
    await expect(dmRow).toContainText('direct 3')
    await page.waitForLoadState('networkidle')
    spaceReads = 0

    // With the channel open: what arrives is read, and its badge goes without the Space being read.
    await channelRow.click()
    await expect(page.getByRole('article').filter({ hasText: 'channel 5' })).toBeVisible()
    await expect(channelRow.locator('.unread-count')).toHaveCount(0)
    await send(otherContext.request, channel.conversationId, 'seen as it comes')
    await expect(page.getByRole('article').filter({ hasText: 'seen as it comes' })).toBeVisible()
    await send(otherContext.request, String(dm.id), 'direct 4')
    await expect(dmRow.locator('.unread-count')).toHaveText('5')
    await expect(dmRow).toContainText('direct 4')
    await expect(channelRow.locator('.unread-count')).toHaveCount(0)
    expect(spaceReads, 'the Space, with the channel open').toBeLessThanOrEqual(1)

    // The same screen, loaded again.
    await page.waitForLoadState('networkidle')
    const stayed = { rows: await rows(page), title: await page.title() }
    await page.reload()
    await expect(dmRow.locator('.unread-count')).toHaveText('5')
    await expect.poll(async () => ({ rows: await rows(page), title: await page.title() })).toEqual(stayed)
  } finally {
    await otherContext.close()
  }
})

test('a channel a teammate creates and writes in appears with its badge', async ({ page, browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA shared ${randomUUID().slice(0, 6)}`)
  const person = await owner.newPerson(workspaceId, 'maker')
  const otherContext = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const teammate = await apiAs(otherContext.request, person.email)
    const grant = await request.put(`/v1/projects/${project.id}/grants/${(await teammate.me()).id}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { role: 'ADMIN' } })
    expect(grant.ok(), await grant.text()).toBe(true)

    await logIn(page, accountA.email)
    const ready = userSocketReady(page)
    await page.goto(`/w/${workspaceId}/chat`)
    await ready
    await page.waitForLoadState('networkidle')

    // Nothing but the message tells this screen: making a channel sends no notice.
    const name = `e2e-made-${randomUUID().slice(0, 8)}`
    const made = await post(otherContext.request, `/v1/workspaces/${workspaceId}/channels`, { name, visibility: 'PUBLIC', teamId: null, projectId: project.id })
    await send(otherContext.request, String(made.conversationId ?? made.id), 'the first words here')
    const row = page.locator('.channel-row, .conv-row', { hasText: name }).first()
    await expect(row.locator('.unread-count')).toHaveText('1')
  } finally {
    await otherContext.close()
  }
})

// What a person reads in another tab is not pushed, and coming back within the Space's fresh time reads nothing.
test('a channel read in another tab loses its badge when the person comes back, without the Space being read', async ({ page, context, browser, request, watchPage }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'back')
  const otherContext = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const writer = await apiAs(otherContext.request, person.email)
    const channel = await owner.createChannel(workspaceId, `e2e-back-${randomUUID().slice(0, 8)}`)
    await owner.addChannelMember(channel.id, (await writer.me()).id)
    await send(otherContext.request, channel.conversationId, 'read in the other tab')

    // This tab's clock runs at a hundredth of the speed, so that what it has read stays current however slow the machine is.
    await page.addInitScript(() => {
      const real = Date.now.bind(Date)
      const start = real()
      Date.now = () => start + Math.floor((real() - start) / 100)
    })
    let spaceReads = 0
    page.on('request', (sent) => {
      if (sent.method() === 'GET' && new URL(sent.url()).pathname === `/v1/workspaces/${workspaceId}/space`) spaceReads += 1
    })
    await logIn(page, accountA.email)
    const ready = userSocketReady(page)
    await page.goto(`/w/${workspaceId}/chat`)
    await ready
    const badge = page.locator('.channel-row', { hasText: channel.name }).first().locator('.unread-count')
    await expect(badge).toHaveText('1')
    await page.waitForLoadState('networkidle')
    const unreadInTitle = async () => Number(/^\((\d+)\)/.exec(await page.title())?.[1] ?? 0)
    await expect.poll(unreadInTitle).toBeGreaterThan(0)
    const before = await unreadInTitle()

    const other = await context.newPage()
    watchPage(other)
    const read = other.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/v1/conversations/${channel.conversationId}/read`)
    await other.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    expect((await read).ok()).toBe(true)
    await other.close()

    spaceReads = 0
    await page.bringToFront()
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
    await expect(badge).toHaveCount(0)
    await expect.poll(unreadInTitle).toBe(before - 1)
    expect(spaceReads, 'the Space, on coming back while it is current').toBe(0)
  } finally {
    await otherContext.close()
  }
})
