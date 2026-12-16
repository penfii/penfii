import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// QA1-E2E-005: in a long channel, the keyboard reaches Join (and, once in, the message box) without passing every
// message's controls; those controls stay reachable after the skip.

async function tabTo(page: Page, name: string): Promise<{ presses: number; passedAMessage: boolean }> {
  let passedAMessage = false
  for (let presses = 1; presses <= 120; presses += 1) {
    await page.keyboard.press('Tab')
    const where = await page.evaluate(() => {
      const active = document.activeElement
      return { text: active?.textContent?.trim() ?? '', inMessage: Boolean(active?.closest('.message')) }
    })
    passedAMessage ||= where.inMessage
    if (where.text === name) return { presses, passedAMessage }
  }
  throw new Error(`${name} not reached`)
}

test('Join and the message box are a skip away in a long channel, before any message control', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-keys-${randomUUID().slice(0, 8)}`)
  for (let index = 1; index <= 60; index += 1) {
    const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
      headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { bodyMd: `history ${String(index)}` },
    })
    expect(sent.ok()).toBe(true)
  }

  await logIn(page, accountB.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeVisible()
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  const toSkip = await tabTo(page, 'Skip to Join')
  expect(toSkip.passedAMessage).toBe(false)
  await expect(page.getByRole('button', { name: 'Skip to Join' })).toBeInViewport()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  const box = page.getByRole('textbox', { name: 'Write a message' })
  await expect(box).toBeVisible()

  // A member: the same first stop leads to the message box; the message controls follow it in order.
  await page.reload()
  await expect(box).toBeVisible()
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  const again = await tabTo(page, 'Skip to the message box')
  expect(again.passedAMessage).toBe(false)
  await page.keyboard.press('Enter')
  await expect(box).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.transcript, .column')))).toBe(true)
})
