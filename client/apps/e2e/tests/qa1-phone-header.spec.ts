import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// CA-19 (header): on a 390px phone the conversation's ☆ is in the top bar, not on a row of its own (a DM has no second
// row at all), and the overlapping member avatars each show one letter, not two cut ones.

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'

test('on a phone the ☆ is in the top bar, a DM has one header row, and member avatars show one letter', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-phone-head-${randomUUID().slice(0, 6)}`)
  const person = await owner.newPerson(workspace, 'phone-head')
  const own = await newRequest.newContext({ baseURL })
  let dmId = ''
  try {
    const personId = (await (await apiAs(own, person.email)).me()).id
    await owner.addChannelMember(channel.id, personId)
    const made = await request.post(`/v1/workspaces/${workspace}/dms`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { userIds: [(await owner.me()).id, personId] } })
    expect(made.ok()).toBe(true)
    dmId = ((await made.json()) as { id: string }).id
  } finally {
    await own.dispose()
  }
  await logIn(page, accountA.email)

  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const bar = page.locator('.mobile-shell > .mobile-bar')
  await expect(bar.getByRole('button', { name: /Favorites/ })).toBeVisible()
  await expect(page.locator('.context-bar .context-actions').getByRole('button', { name: /Favorites/ })).toHaveCount(0)
  for (const letters of await page.locator('.member-stack .avatar').allTextContents()) expect([...letters.trim()].length).toBe(1)

  await page.goto(`/w/${workspace}/c/${dmId}`)
  await expect(bar.getByRole('button', { name: /Favorites/ })).toBeVisible()
  await expect(page.locator('.conversation-frame > .context-bar')).toBeHidden()
})
