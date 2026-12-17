import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// FEA-113 at every width: the first typed letter in the composer starts where a message's text starts (M47 put the
// short box's own padding over the composer's, 8px off).

async function starts(page: Page) {
  return page.evaluate(() => {
    const column = document.querySelector('.conversation > .column:not(.thread-column)')!
    const paragraphs = [...column.querySelectorAll('.message-main p')]
    const node = document.createTreeWalker(paragraphs[paragraphs.length - 1]!, NodeFilter.SHOW_TEXT).nextNode()!
    const range = document.createRange()
    range.setStart(node, 0)
    range.setEnd(node, 1)
    const area = column.querySelector('.composer textarea.md-textarea')!
    const style = getComputedStyle(area)
    return { body: range.getBoundingClientRect().left, typed: area.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft) }
  })
}

test('the composer text starts where message text starts at 390, 1280, 1920 and 2560px, with 서식 open or not', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-align-${randomUUID().slice(0, 5)}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'Where the letters start.' },
  })
  expect(sent.ok()).toBe(true)
  await logIn(page, accountA.email)
  for (const [width, height] of [[390, 844], [1280, 800], [1920, 1080], [2560, 1100]] as const) {
    await page.setViewportSize({ width, height })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    await expect(page.locator('.message-main p').last()).toBeVisible()
    const box = page.locator('.conversation > .column:not(.thread-column) .composer textarea.md-textarea')
    await expect(box).toBeVisible()
    const closed = await starts(page)
    expect(Math.abs(closed.body - closed.typed), `${String(width)}px`).toBeLessThan(1)
    await page.locator('.conversation > .column:not(.thread-column) .composer').getByRole('button', { name: 'Format', exact: true }).click()
    const open = await starts(page)
    expect(Math.abs(open.body - open.typed), `${String(width)}px with formatting open`).toBeLessThan(1)
    await page.locator('.conversation > .column:not(.thread-column) .composer').getByRole('button', { name: 'Format', exact: true }).click()
  }
})

// PR-M3: at 3840px the star and the other header actions end where the messages' block ends (not ~3000px from the title).
test('at 3840px the header actions stay with the block of messages and the composer', async ({ page, request }) => {
  await page.setViewportSize({ width: 3840, height: 2160 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-wide-${randomUUID().slice(0, 5)}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'A line for the block.' },
  })
  expect(sent.ok()).toBe(true)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await expect(page.locator('.message').last()).toBeVisible()
  // The messages and the composer are drawn from the conversation itself, the header's actions only once the Workspace list has the
  // channel (until then the title says "Loading"): wait for what is measured, not for the part that happens to come first.
  await expect(page.locator('.context-bar .context-actions')).toBeVisible()
  const edges = await page.evaluate(() => {
    const right = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().right
    const column = document.querySelector('.conversation > .column:not(.thread-column)')!
    return { actions: right('.context-bar .context-actions'), composer: column.querySelector('.composer')!.getBoundingClientRect().right, block: column.querySelector('.message')!.getBoundingClientRect().right }
  })
  // The actions end within a block's width and a few padding steps of the composer's right edge, never at the window's.
  expect(edges.actions).toBeLessThan(edges.composer + 80)
  expect(edges.actions).toBeLessThan(edges.block + 80)
})
