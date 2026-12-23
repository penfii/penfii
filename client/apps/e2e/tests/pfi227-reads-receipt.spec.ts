import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'
import { passTime, trackLiveSockets } from '../support/heartbeats'

// PFI-227 (reads x message receipt): messages arrive while the same person reads in one tab, has the side list in a
// second and another screen in a third. Reading, marking unread and a muted channel end with the counts, the tab title
// and the DM previews that a page loaded again shows. PFI-222's own cases (one tab) are in pfi222-counts.spec.ts.
// A read is not pushed to the person's other tabs: they learn it when the person comes back to them. Here that is after the
// fresh time, which reads the Space; coming back within it counts instead (pfi222-counts.spec.ts).

async function post(request: APIRequestContext, method: 'post' | 'put', path: string, data?: unknown): Promise<Record<string, unknown>> {
  const response = await request[method](path, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.ok(), `${path}: ${text}`).toBe(true)
  return (text ? JSON.parse(text) : {}) as Record<string, unknown>
}

/** The rows of the side list: channels and DMs are drawn differently. */
const sideRows = (page: Page) => page.locator('.workspace-nav').locator('.channel-row, .conv-row')
const rows = (page: Page) => sideRows(page).allInnerTexts()
const titleCount = async (page: Page) => Number(/^\((\d+)\)/.exec(await page.title())?.[1] ?? 0)
const badge = (page: Page, name: string) => sideRows(page).filter({ hasText: name }).first().locator('.unread-count')

test('messages while the person reads, marks unread and mutes: every tab ends as a page loaded again', async ({ page, context, browser, request }) => {
  test.setTimeout(180_000)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const reader = await owner.newPerson(workspaceId, 'reads')
  const tag = randomUUID().slice(0, 8)
  const otherContext = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const mine = await apiAs(otherContext.request, reader.email)
    const me = await mine.me()
    // The side list shows ten channels and always the open one, whatever its place: names that sort first keep these three
    // out of the fold in every tab, however many channels earlier specs left in the Workspace.
    const make = async (kind: string) => {
      const channel = await owner.createChannel(workspaceId, `e2e-00-${kind}-${tag}`)
      await owner.addChannelMember(channel.id, me.id)
      return channel
    }
    const live = await make('live')
    const later = await make('later')
    const quiet = await make('quiet')
    await post(otherContext.request, 'put', `/v1/channels/${quiet.id}/mute`)
    const dm = await post(request, 'post', `/v1/workspaces/${workspaceId}/dms`, { userIds: [me.id, (await owner.me()).id] })
    const send = (conversationId: string, bodyMd: string) => post(request, 'post', `/v1/conversations/${conversationId}/messages`, { bodyMd, threadRootId: null, replyToId: null })
    await send(String(dm.id), 'hello')
    for (let n = 1; n <= 3; n += 1) await send(later.conversationId, `later ${n}`)

    /** The server's own view of what is left unread, so that a page is loaded only after a read has arrived. */
    const unreadFrom = async (conversationId: string) => {
      const state = (await (await otherContext.request.get(`/v1/conversations/${conversationId}/read`)).json()) as { readThroughSeq: number; manualUnreadFromSeq: number | null }
      return state.manualUnreadFromSeq ?? state.readThroughSeq + 1
    }
    /** What coming back to a tab does, after what it holds has stopped being fresh. */
    const comeBack = async (tab: Page) => {
      await passTime(tab, 40_000)
      await tab.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
      await tab.waitForLoadState('networkidle')
    }
    const open = async (tab: Page, url: string) => {
      const ready = userSocketReady(tab)
      await tab.goto(url)
      await ready
      await tab.waitForLoadState('networkidle')
      return tab
    }
    // The clock that the other tabs install is the context's: it moves this first tab too.
    await trackLiveSockets(context)
    await logIn(page, reader.email)
    const reading = await open(page, `/w/${workspaceId}/c/${live.id}`)
    const tabWithClock = async (url: string) => {
      const tab = await context.newPage()
      await tab.clock.install()
      return open(tab, url)
    }
    const list = await tabWithClock(`/w/${workspaceId}/chat`)
    const elsewhere = await tabWithClock(`/w/${workspaceId}/projects`)
    const dmName = (await owner.me()).displayName

    /** The side list and title of the two chat tabs, and the title of the third, are those of a page loaded now. */
    const asLoadedAgain = async (step: string) => {
      const fresh = await open(await context.newPage(), `/w/${workspaceId}/chat`)
      try {
        await test.step(step, async () => {
          await comeBack(list)
          await comeBack(elsewhere)
          // Both sides are read again at each try: the page loaded now also settles only after its first answers.
          await expect.poll(async () => {
            const loaded = { rows: await rows(fresh), title: await titleCount(fresh) }
            const kept = { list: await rows(list), reading: await rows(reading), titles: [await titleCount(list), await titleCount(reading), await titleCount(elsewhere)] }
            return loaded.rows.length >= 4 && JSON.stringify(kept) === JSON.stringify({ list: loaded.rows, reading: loaded.rows, titles: [loaded.title, loaded.title, loaded.title] }) ? 'same' : JSON.stringify({ loaded, kept })
          }, { message: step }).toBe('same')
        })
      } finally {
        await fresh.close()
      }
    }

    // Read as it arrives, several at once: no badge is left in any tab.
    await Promise.all([1, 2, 3, 4, 5].map((n) => send(live.conversationId, `burst ${n}`)))
    for (let n = 1; n <= 5; n += 1) await expect(reading.getByRole('article').filter({ hasText: `burst ${n}` })).toBeVisible()
    await expect.poll(() => unreadFrom(live.conversationId)).toBe(6)
    await expect(badge(list, live.name)).toHaveCount(0)
    await expect(badge(reading, live.name)).toHaveCount(0)
    await asLoadedAgain('read as it arrives')

    // A DM and a muted channel receive while the person reads another channel: nothing is lost.
    await send(quiet.conversationId, 'quiet 1')
    await send(quiet.conversationId, 'quiet 2')
    await send(String(dm.id), 'direct 1')
    await send(String(dm.id), 'direct 2')
    await expect(badge(list, dmName)).toHaveText('3')
    await expect(sideRows(list).filter({ hasText: dmName }).first()).toContainText('direct 2')
    await asLoadedAgain('a DM and a muted channel')

    // Reading what waited: the badge goes in every tab.
    await sideRows(reading).filter({ hasText: later.name }).first().click()
    await expect(reading.getByRole('article').filter({ hasText: 'later 3' })).toBeVisible()
    await expect.poll(() => unreadFrom(later.conversationId)).toBe(4)
    await comeBack(list)
    await expect(badge(list, later.name)).toHaveCount(0)
    await asLoadedAgain('the waiting channel read')

    // Marked unread from the second message, and more arrive while it stays open: they stay unread.
    const second = reading.getByRole('article').filter({ hasText: 'later 2' })
    await second.hover()
    await second.getByRole('button', { name: 'Message actions' }).click()
    await reading.getByRole('menuitem', { name: 'Mark unread from here' }).click()
    await expect(badge(reading, later.name)).toHaveText('2')
    await expect.poll(() => unreadFrom(later.conversationId)).toBe(2)
    await send(later.conversationId, 'later 4')
    await expect(reading.getByRole('article').filter({ hasText: 'later 4' })).toBeVisible()
    await expect(badge(list, later.name)).toHaveText('3')
    await expect(badge(reading, later.name)).toHaveText('3')
    await asLoadedAgain('marked unread, then one more')

    // Two tabs on the same channel: what both show is read, and neither keeps a badge.
    await open(list, `/w/${workspaceId}/c/${live.id}`)
    await sideRows(reading).filter({ hasText: live.name }).first().click()
    await expect(reading.getByRole('article').filter({ hasText: 'burst 5' })).toBeVisible()
    await send(live.conversationId, 'for both tabs')
    for (const tab of [reading, list]) {
      await expect(tab.getByRole('article').filter({ hasText: 'for both tabs' })).toBeVisible()
    }
    await expect.poll(() => unreadFrom(live.conversationId)).toBe(7)
    await comeBack(list)
    for (const tab of [reading, list]) await expect(badge(tab, live.name)).toHaveCount(0)
    await asLoadedAgain('two tabs on one channel')

    // One of the two marks it unread while the other still has it open: whatever the server keeps, all tabs agree.
    const both = reading.getByRole('article').filter({ hasText: 'for both tabs' })
    await both.hover()
    await both.getByRole('button', { name: 'Message actions' }).click()
    await reading.getByRole('menuitem', { name: 'Mark unread from here' }).click()
    await expect(badge(reading, live.name)).toHaveText('1')
    await send(live.conversationId, 'after the mark')
    await expect(list.getByRole('article').filter({ hasText: 'after the mark' })).toBeVisible()
    await reading.waitForLoadState('networkidle')
    await list.waitForLoadState('networkidle')
    await asLoadedAgain('marked unread in one of two tabs')
  } finally {
    await otherContext.close()
  }
})
