import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// M49 (CA-02, CA-03): a conversation with unread messages opens at the first unread one, under a "New messages" line, and
// only what was on screen counts as read; "Jump to latest" reads the rest. A link aimed at a message wins.

const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }
const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'

async function post(request: APIRequestContext, path: string, data: unknown): Promise<Record<string, unknown>> {
  const response = await request.post(path, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  expect(response.ok(), await response.text()).toBe(true)
  return (await response.json()) as Record<string, unknown>
}

async function readState(request: APIRequestContext, conversationId: string): Promise<{ generation: number; readThroughSeq: number }> {
  const response = await request.get(`/v1/conversations/${conversationId}/read`, { headers: HEADERS })
  expect(response.ok(), await response.text()).toBe(true)
  return (await response.json()) as { generation: number; readThroughSeq: number }
}

test('a long unread stretch opens at its first message under a line, and only what was shown is read', async ({ page, request }) => {
  test.setTimeout(120_000)
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-unread-${randomUUID().slice(0, 8)}`)
  const reader = await newRequest.newContext({ baseURL })
  try {
    const readerApi = await apiAs(reader, accountB.email)
    const me = await readerApi.me()
    await owner.addChannelMember(channel.id, me.id)
    const sent: Array<{ id: string; seq: number }> = []
    for (let n = 1; n <= 80; n += 1) {
      const message = await post(request, `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: `u-${String(n).padStart(3, '0')}` })
      sent.push({ id: String(message.id), seq: Number(message.streamSeq) })
    }
    // The reader had read the first twenty.
    const state = await readState(reader, channel.conversationId)
    await post(reader, `/v1/conversations/${channel.conversationId}/read`, { generation: state.generation, readThroughSeq: sent[19].seq, scope: 'explicit', observed: true })

    await logIn(page, accountB.email)
    const row = (text: string) => page.getByRole('article').filter({ hasText: text })
    const line = page.getByRole('separator', { name: 'New messages' })

    // A link aimed at a message wins: it opens there, without the line.
    await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${sent[4].id}`)
    await expect(row('u-005')).toBeInViewport()
    await expect(line).toHaveCount(0)

    // Opened plainly: at the first unread message, under the line; the newest is not on screen.
    await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
    await expect(line).toBeVisible()
    await expect(row('u-021')).toBeInViewport()
    await expect(row('u-080')).not.toBeInViewport()
    const firstAfterLine = page.locator('.unread-line + *').first()
    await expect(firstAfterLine).toContainText('u-021')
    // L29: the line is in view, so there is no button to go to it; scrolled out above, the button brings it back.
    const back = page.getByRole('button', { name: '↑ First unread' })
    await expect(back).toHaveCount(0)
    await page.locator('.transcript .scroller').first().evaluate((element) => element.scrollBy(0, 400))
    await expect(line).not.toBeInViewport()
    await expect(back).toBeVisible()
    await back.click()
    await expect(line).toBeInViewport()
    await expect(back).toHaveCount(0)
    // Only what was shown counts as read: the position moves past the twentieth, never to the newest.
    await expect.poll(async () => (await readState(reader, channel.conversationId)).readThroughSeq).toBeGreaterThan(sent[19].seq)
    expect((await readState(reader, channel.conversationId)).readThroughSeq).toBeLessThan(sent[79].seq)

    // "Jump to latest" shows the newest and reads the rest.
    await page.getByRole('button', { name: '↓ Jump to latest' }).click()
    await expect(row('u-080')).toBeInViewport()
    await expect.poll(async () => (await readState(reader, channel.conversationId)).readThroughSeq).toBe(sent[79].seq)

    // CA-03: "Mark unread from here" puts the line there and the side list counts it at once; coming back opens there.
    const target = row('u-075')
    await target.hover()
    await target.getByRole('button', { name: 'Message actions' }).click()
    await page.getByRole('menuitem', { name: 'Mark unread from here' }).click()
    await expect(page.locator('.unread-line + *').first()).toContainText('u-075')
    const channelLink = page.locator('.tree-link').filter({ hasText: channel.name })
    await expect(channelLink.locator('.unread-count')).toHaveText('6')
    await page.goto(`/w/${workspace}`)
    await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
    await expect(page.locator('.unread-line + *').first()).toContainText('u-075')
    await expect(row('u-075')).toBeInViewport()
  } finally {
    await reader.dispose()
  }
})
