import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// The member-invitation switch of a private channel: shown as it is, and a member may add people only while it is on.

const HEADERS = { 'x-penfii-client': '1' }

test('the member-invitation switch is shown as saved and gives and takes a member’s "add"', async ({ page, browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const member = await owner.newPerson(workspaceId, 'invites')
  const other = await owner.newPerson(workspaceId, 'invitee')
  const send = async <T>(method: string, path: string, data?: unknown) => {
    const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
    expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(true)
    return (await response.json().catch(() => undefined)) as T
  }
  const channel = await send<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/channels`, { name: `qa-invites-${randomUUID().slice(0, 8)}`, visibility: 'PRIVATE' })
  const { items } = await send<{ items: Array<{ userId: string; email: string }> }>('GET', `/v1/workspaces/${workspaceId}/members`)
  await send('PUT', `/v1/channels/${channel.id}/members/${items.find((item) => item.email === member.email)!.userId}`)

  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block' })
  try {
    const theirs = await context.newPage()
    await logIn(theirs, member.email)
    await logIn(page, accountA.email)
    const dialog = (of: Page) => of.getByRole('dialog', { name: 'Add people' })
    const members = (of: Page) => dialog(of).getByRole('list', { name: 'Members' })
    const toggle = dialog(page).getByRole('checkbox', { name: 'Let members add other people' })
    const manage = async () => {
      await page.goto(`/w/${workspaceId}/c/${channel.id}?settings=1&members=1`)
      await expect(members(page)).toContainText(member.name)
    }
    const open = async () => {
      await theirs.goto(`/w/${workspaceId}/c/${channel.id}`)
      await theirs.getByRole('button', { name: 'Add people' }).click()
      await expect(members(theirs)).toContainText(member.name)
    }
    const search = dialog(theirs).getByLabel('Find people to add')

    await manage()
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(toggle).toBeChecked()
    await page.reload()
    await expect(members(page)).toContainText(member.name)
    await expect(toggle).toBeChecked()

    await open()
    await search.fill(other.name)
    await dialog(theirs).getByRole('button', { name: new RegExp(other.name) }).click()
    await expect(members(theirs)).toContainText(other.name)

    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await page.reload()
    await expect(members(page)).toContainText(member.name)
    await expect(toggle).not.toBeChecked()
    await open()
    await expect(search).toHaveCount(0)
  } finally {
    await context.close()
  }
})
