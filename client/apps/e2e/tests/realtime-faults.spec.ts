import { randomUUID } from 'node:crypto'
import type { Locator } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, type Api } from '../support/api'
import { heldSockets } from '../support/sockets'

/**
 * PFI-267: the connections of one person are broken, repeated and reordered while another person changes things, and the
 * screen ends up as the server has it. Nothing is timed: the faults are put in and taken out by the test.
 */

/** How far the pill's word reaches out of its button, or the button out of the bar it sits in. */
const outside = (pill: Locator) => pill.locator('button').evaluate((button) => {
  const box = button.getBoundingClientRect()
  const word = button.querySelector('span')!.getBoundingClientRect()
  const bar = button.closest('.rail')!.getBoundingClientRect()
  return Math.max(box.left - word.left, word.right - box.right, bar.left - box.left, box.right - bar.right)
})

const headers = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })

async function say(owner: Api, conversationId: string, bodyMd: string) {
  const response = await owner.request.post(`/v1/conversations/${conversationId}/messages`, { headers: headers(), data: { bodyMd } })
  expect(response.ok(), await response.text()).toBe(true)
  return (await response.json()) as { id: string; version: number }
}

async function edit(owner: Api, message: { id: string; version: number }, bodyMd: string) {
  const response = await owner.request.patch(`/v1/messages/${message.id}`, { headers: headers(), data: { bodyMd, expectedVersion: message.version } })
  expect(response.ok(), await response.text()).toBe(true)
  message.version += 1
}

test('a conversation catches up after a cut, a failed read and repeated notices, and closes when access ended', async ({ page, playwright, request, allowProblem }) => {
  // The one read the test fails, the sockets it cuts, and what a person removed from a channel is told.
  // Firefox words a cut socket as a connection to ws:// that could not be made or was interrupted.
  allowProblem(/502|WebSocket|404|Not Found|(connection to the server at|connection to) ws:/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const member = await owner.newPerson(workspaceId, 'faults')
  const own = await playwright.request.newContext({ baseURL: test.info().project.use.baseURL, ignoreHTTPSErrors: true })
  const memberId = (await (await apiAs(own, member.email)).me()).id
  await own.dispose()
  const channel = await owner.createChannel(workspaceId, `e2e-faults-${randomUUID().slice(0, 6)}`, 'PRIVATE')
  await owner.addChannelMember(channel.id, memberId)
  const first = await say(owner, channel.conversationId, 'first as written')
  const second = await say(owner, channel.conversationId, 'second to be deleted')

  const chat = await heldSockets(page, /\/v1\/ws\?conversationId=/)
  const notices = await heldSockets(page, /\/v1\/ws\/user/)
  let failures = 0
  let failed = 0
  await page.route(/\/v1\/conversations\/[^/]+\/messages\?/, async (route) => {
    if (failures === 0) return route.fallback()
    failures -= 1
    failed += 1
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, member.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const row = (text: string) => page.locator('.message').filter({ hasText: text })
  await expect(row('second to be deleted')).toBeVisible()

  await test.step('cut, changed while away, the first read after it refused', async () => {
    await chat.cut()
    await edit(owner, first, 'first, edited while away')
    const gone = await owner.request.delete(`/v1/messages/${second.id}`, { headers: headers() })
    expect(gone.ok(), await gone.text()).toBe(true)
    await say(owner, channel.conversationId, 'third, sent while away')
    failures = 1
    await chat.restore(page)
    await expect(row('first, edited while away')).toBeVisible()
    await expect(row('third, sent while away')).toBeVisible()
    await expect(row('second to be deleted')).toHaveCount(0)
    expect(failed).toBe(1)
  })

  await test.step('notices repeated and in the wrong order', async () => {
    chat.hold()
    await edit(owner, first, 'first, edited again')
    const fourth = await say(owner, channel.conversationId, 'fourth')
    // These two changes' own notices: a socket that is still catching up holds older ones too, so a count says nothing.
    await expect.poll(() => chat.heldFrames().some((frame) => frame.messageId === first.id && frame.messageVersion === first.version)).toBe(true)
    await expect.poll(() => chat.heldFrames().some((frame) => frame.messageId === fourth.id)).toBe(true)
    chat.replay()
    await expect(row('first, edited again')).toHaveCount(1)
    await expect(row('fourth')).toHaveCount(1)
  })

  await test.step('the status says the server is away, and then that it is back', async () => {
    const status = page.locator('.connection-pill')
    await expect(status).toHaveCount(0)
    await notices.cut()
    // The product says nothing for five seconds.
    await expect(status.getByRole('button', { name: 'Reconnecting' })).toBeVisible({ timeout: 15_000 })
    // UI-1 O-5: the word is inside the pill, and the pill inside the left bar.
    expect.soft(await outside(status), 'the word of the pill sticks out by these pixels').toBeLessThanOrEqual(0)
    await status.getByRole('button').focus()
    await expect(page.getByRole('tooltip')).toHaveText('The connection to the server was lost. Reconnecting; new content may be late.')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await notices.restore(page)
    await expect(status.getByRole('button', { name: 'Reconnected' })).toBeVisible()
    expect.soft(await outside(status), 'the word of the pill sticks out by these pixels').toBeLessThanOrEqual(0)
    await expect(status).toHaveCount(0, { timeout: 10_000 })
  })

  await test.step('removed from the channel while cut off', async () => {
    await chat.cut()
    await owner.removeChannelMember(channel.id, memberId)
    await chat.restore(page)
    await expect(page.getByRole('heading', { name: 'This conversation cannot be opened' })).toBeVisible()
    await expect(row('first, edited again')).toHaveCount(0)
  })
})

test('a Board ends as the server has it when its notices are repeated and reordered', async ({ page, request, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `e2e-faults ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'as created')
  // A later notice replaces the read an earlier one started (Firefox and WebKit report the given-up read).
  allowProblem(new RegExp(`^request failed: GET [^ ]*/v1/projects/${project.id}/(board|planning|workflow) \\((net::ERR_ABORTED|NS_BINDING_ABORTED|Load request cancelled)\\)$`))
  const board = await heldSockets(page, /\/v1\/ws\/projects\//)
  // Held from the start: `project.ready` says that the server has subscribed the socket, and only then is a change told to it.
  // A connection the route has seen is not that yet, and what changed before is never sent as a notice.
  board.hold()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await expect(page.getByText('as created')).toBeVisible()
  await board.subscribed()
  // The first `project.ready` has the page read once more. That read is over before anything changes, so that what the
  // page shows at the end comes from the notices.
  const readAgain = page.waitForResponse((response) => response.url().endsWith(`/v1/projects/${project.id}/board`))
  board.release()
  await (await readAgain).finished()
  board.hold()
  let revision = ticket.revisionNo
  for (const title of ['renamed once', 'renamed twice']) {
    const response = await request.patch(`/v1/tickets/${ticket.id}`, { headers: headers(), data: { title, expectedRevision: revision } })
    expect(response.ok(), await response.text()).toBe(true)
    revision += 1
  }
  for (const changed of [ticket.revisionNo + 1, ticket.revisionNo + 2]) {
    await expect.poll(() => board.heldFrames().some((frame) => frame.ticketId === ticket.id && frame.ticketRevisionNo === changed)).toBe(true)
  }
  // Nothing has told the page yet.
  await expect(page.getByText('as created')).toBeVisible()
  board.replay()
  await expect(page.getByText('renamed twice')).toBeVisible()
  await expect(page.getByText('renamed once')).toHaveCount(0)
})
