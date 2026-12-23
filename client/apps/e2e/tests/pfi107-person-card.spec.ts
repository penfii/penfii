import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'
import { expect, test } from '../support/test'

/**
 * The profile card of a message's author lists the person's Teams. A person in many Teams must not push the card under the
 * composer or off the window: the list scrolls inside the card and the card's action ("Profile" for oneself) stays in reach.
 * Every message has its author's name (another person's message stands between each two), so the card is opened from the top,
 * the middle and the foot of the list whatever minute the messages are sent in: messages of one author and one minute are grouped
 * under a single name, and a run that crossed a minute opened the card from the middle, where its top went under the header.
 * The person is made for the test and is in exactly 15 Teams (an explicit fixture): the shared accounts gain no Teams, so other
 * specs, engines and repeats see the same data (PFI-121).
 */
const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

for (const size of [{ width: 1280, height: 600 }, { width: 390, height: 844 }]) {
  test(`the author card of a person in 15 Teams stays inside the window with its action in reach at ${String(size.width)}x${String(size.height)}`, async ({ page, request }) => {
    test.slow()
    await page.setViewportSize(size)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = randomUUID().slice(0, 6)
    const person = await owner.newPerson(workspaceId, 'card')
    await logIn(page, person.email)
    const me = await call<{ id: string }>(page.request, 'GET', '/v1/me')
    for (let index = 1; index <= 15; index += 1) {
      await call(request, 'POST', `/v1/workspaces/${workspaceId}/teams`, { name: `e2e-card team ${tag} ${String(index).padStart(2, '0')}`, members: [{ userId: me.id, role: 'MANAGER' }] })
    }
    const channel = await owner.createChannel(workspaceId, `e2e-card-${tag}`)
    await owner.addChannelMember(channel.id, me.id)
    let lastSeq = 0
    for (let index = 1; index <= 12; index += 1) {
      await call(page.request, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: `message ${String(index)} ${tag}`, threadRootId: null, replyToId: null })
      lastSeq = (await call<{ streamSeq: number }>(request, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: `between ${String(index)} ${tag}`, threadRootId: null, replyToId: null })).streamSeq
    }
    // Read before it is opened: the unread mark above the list goes when the messages are read, and moves the list (PFI-242).
    const { generation } = await call<{ generation: number }>(page.request, 'GET', `/v1/conversations/${channel.conversationId}/read`)
    await call(page.request, 'POST', `/v1/conversations/${channel.conversationId}/read`, { generation, readThroughSeq: lastSeq, scope: 'explicit', observed: true })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const column = page.locator('.conversation > .column:not(.thread-column)')
    await expect(column.locator('.message').last()).toBeVisible()
    await expect(column.locator('.unread-flag')).toHaveCount(0)
    const named = column.locator('.message', { hasText: new RegExp(`message \\d+ ${tag}`) })
    await expect(named).toHaveCount(12)
    for (let index = 11; index >= 0; index -= 1) {
      const message = named.nth(index)
      await message.scrollIntoViewIfNeeded()
      await message.locator('.message-meta .author-link').first().click()
      const card = page.locator('.person-card')
      await expect(card.getByRole('link', { name: new RegExp(`e2e-card team ${tag}`) })).toHaveCount(15)
      await expect(card.locator('.person-teams a'), 'the person is in exactly the 15 Teams of this test').toHaveCount(15)
      // The action is in reach without scrolling anything.
      await expectReachable(card.getByRole('link', { name: 'Profile' }))
      // The list scrolls inside the card, and its first and last Team are brought into reach by scrolling the list to them.
      const teams = card.locator('.person-teams')
      expect(await teams.evaluate((list) => list.scrollHeight > list.clientHeight), 'the Team list scrolls inside the card').toBe(true)
      for (const number of ['01', '15']) {
        const link = card.getByRole('link', { name: `e2e-card team ${tag} ${number}` })
        await link.evaluate((element) => {
          const list = element.closest<HTMLElement>('.person-teams')!
          const box = element.getBoundingClientRect()
          const frame = list.getBoundingClientRect()
          if (box.top < frame.top) list.scrollTop -= frame.top - box.top
          else if (box.bottom > frame.bottom) list.scrollTop += box.bottom - frame.bottom
        })
        await expectReachable(link)
        await expectReachable(card.getByRole('link', { name: 'Profile' }))
      }
      // The card lies inside the window and does not reach under the composer.
      const place = await page.evaluate(() => {
        const box = document.querySelector('.person-card')!.closest('[role="dialog"]')!.getBoundingClientRect()
        const composer = document.querySelector('.conversation > .column:not(.thread-column) .composer')!.getBoundingClientRect()
        const list = document.querySelector('.conversation > .column:not(.thread-column) .scroller')!.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, listTop: list.top, composerTop: composer.top, width: innerWidth, height: innerHeight }
      })
      expect(place.top).toBeGreaterThanOrEqual(0)
      expect(place.left).toBeGreaterThanOrEqual(0)
      expect(place.right).toBeLessThanOrEqual(place.width)
      expect(place.bottom).toBeLessThanOrEqual(place.height)
      if (size.width > 600) expect(place.top, 'the card does not go under the header').toBeGreaterThanOrEqual(place.listTop)
      if (size.width > 600) expect(place.bottom <= place.composerTop + 1 || place.top >= place.composerTop, 'the card does not cover the composer').toBe(true)
      await page.keyboard.press('Escape')
      await expect(card).toHaveCount(0)
    }
  })
}
