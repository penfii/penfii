import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// CA-05, L2 (PFI-147, PFI-155): a channel row in the side list wraps its name to at most two lines and then cuts it, its unread
// count is never under the gear, and where a pointer can hover the gear shows on hover and on keyboard focus only.

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'

test('a long channel name wraps to two lines at most, the count stays clear of the gear, and the gear waits for hover or focus', async ({ page, request }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const name = `e2e-very-long-channel-name-for-the-side-list-${randomUUID().slice(0, 8)}`
  const channel = await owner.createChannel(workspace, name)
  const other = await newRequest.newContext({ baseURL })
  try {
    const member = await apiAs(other, accountB.email)
    await owner.addChannelMember(channel.id, (await member.me()).id)
    for (const text of ['one', 'two', 'three']) {
      const sent = await other.post(`/v1/conversations/${channel.conversationId}/messages`, {
        headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
        data: { bodyMd: text },
      })
      expect(sent.ok()).toBe(true)
    }
  } finally {
    await other.dispose()
  }

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/inbox`)
  await page.getByRole('link', { name: 'Chat', exact: true }).click()
  const link = page.locator('.workspace-nav .tree-link').filter({ hasText: name }).first()
  await expect(link).toBeVisible()
  const row = link.locator('xpath=..')
  const gear = row.getByRole('button', { name: 'Channel settings' })
  const badge = link.locator('.unread-count')
  await expect(badge).toHaveText('3')
  // Two lines at most, then cut with an ellipsis; the whole name is the title.
  const box = await link.boundingBox()
  expect(box?.height ?? 0).toBeLessThan(70)
  expect(box?.height ?? 0).toBeGreaterThan(40)
  await expect(link).toHaveAttribute('title', `#${name}`)
  // Not hovered: no gear taking the room. Hovered: the gear, and the count still clear of it.
  await page.mouse.move(0, 0)
  await expect(gear).toBeHidden()
  await link.hover()
  await expect(gear).toBeVisible()
  const [b, g] = [await badge.boundingBox(), await gear.boundingBox()]
  expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual(g?.x ?? 0)
  // Keyboard: focus on the link shows the gear, and Tab reaches it.
  await page.mouse.move(0, 0)
  await link.focus()
  await expect(gear).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(gear).toBeFocused()
})

// The E2E accounts manage every channel, so each row here holds both controls; a row's link ending at the row's own edge
// is what makes counts line up with rows that hold one control or none (the QA stack has those).
test('with the pointer away, a row\'s link and its count end at the row\'s edge, however many controls hide there', async ({ page, request }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await owner.createChannel(workspace, `e2e-edge-${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  // A collapsed control takes neither width nor the row's gap (d202668 left the gap: counts at 297, 301 and 305 px).
  const gaps = () => page.locator('.workspace-nav li:has(> .tree-link.channel-row)').evaluateAll((rows) => rows.map((row) => {
    const link = row.querySelector(':scope > .tree-link')!.getBoundingClientRect()
    const box = row.getBoundingClientRect()
    const style = getComputedStyle(row)
    const controls = row.querySelectorAll(':scope > .channel-settings-trigger, :scope > .row-menu').length
    return { controls, gap: Math.round((box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth) - link.right) * 2) / 2 }
  }))
  await page.goto(`/w/${workspace}/chat`)
  await expect(page.locator('.workspace-nav .channel-row').first()).toBeVisible()
  await page.mouse.move(0, 0)
  const chat = await gaps()
  expect(chat.some((row) => row.controls === 2), JSON.stringify(chat)).toBe(true)
  expect(chat.every((row) => row.gap === 0), JSON.stringify(chat)).toBe(true)
})
