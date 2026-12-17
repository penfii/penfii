import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// CA-04, PFI-154: the browser tab says in which Workspace the person is (first), where, and how many Chat messages are unread.

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
const unreadIn = (title: string) => Number(/^\((\d+)\) /.exec(title)?.[1] ?? 0)

test('the tab title names the place and the Workspace and counts unread messages', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const name = `e2e-title-${randomUUID().slice(0, 8)}`
  const channel = await owner.createChannel(workspace, name)
  const other = await newRequest.newContext({ baseURL })
  try {
    const member = await apiAs(other, accountB.email)
    await owner.addChannelMember(channel.id, (await member.me()).id)
    for (const text of ['one', 'two']) {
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
  await expect(page).toHaveTitle(/^\(\d+\) .+ – Inbox – Penfii$/)
  const before = unreadIn(await page.title())
  expect(before).toBeGreaterThanOrEqual(2)

  // Opening the channel reads it: the place is the channel, and its two messages leave the count.
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await expect(page).toHaveTitle(new RegExp(` – #${name} – Penfii$`))
  await expect.poll(async () => unreadIn(await page.title())).toBe(before - 2)
})
