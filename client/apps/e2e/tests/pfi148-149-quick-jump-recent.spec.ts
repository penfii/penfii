import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-148, PFI-149: Quick jump opens from the keyboard and from the rail, lists commands and the recent visits, and a visited ticket
// shows on the Recent visits page until the person stops the recording or clears the history.

test('Quick jump lists commands and the places, opens from the rail button, and closes on Escape', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/inbox`)
  await page.getByRole('button', { name: 'Open quick jump (Ctrl K)' }).click()
  const box = page.getByRole('combobox')
  await expect(box).toBeFocused()
  for (const name of ['New Doc', 'Open settings', 'Show keyboard shortcuts', 'Inbox', 'My Work']) {
    await expect(page.getByRole('option', { name: new RegExp(name) })).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(box).toBeHidden()
  await page.keyboard.press('Control+k')
  await expect(box).toBeVisible()
  await box.fill('inbo')
  await expect(page.getByRole('option', { name: /Inbox/ }).first()).toBeVisible()
  await expect(page.getByRole('option', { name: /Search everything for/ })).toBeVisible()
})

test('a visited ticket is on the Recent visits page, can be removed, and recording can be stopped', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const project = await owner.createProject(workspace, `e2e-recent-${randomUUID().slice(0, 8)}`)
  const title = `e2e-visit-${randomUUID().slice(0, 8)}`
  const ticket = await owner.createTicket(project.id, title)
  await logIn(page, accountA.email)
  // The visit is sent after the ticket was read and nothing waits for it: leaving the page before the answer would cancel the request
  // and no visit would be written, so the test waits for that answer, not for a moment. The Project under the ticket notes its own visit.
  const recorded = page.waitForResponse((response) => response.url().endsWith('/v1/recent-visits') && response.request().method() === 'POST'
    && (response.request().postDataJSON() as { targetId?: string }).targetId === ticket.id && response.ok())
  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await expect(page.getByText(ticket.key).first()).toBeVisible()
  await recorded
  await page.goto(`/w/${workspace}/recent`)
  const row = page.getByRole('link', { name: new RegExp(title) })
  await expect(row).toBeVisible()
  await page.getByRole('button', { name: new RegExp(`^Remove .*${title}.* from history$`) }).click()
  await expect(row).toBeHidden()

  // Stopping the recording says so on the page and in Quick jump; it is the person's own setting.
  await page.goto(`/w/${workspace}/settings/recent`)
  // The change is saved when the server has answered; leaving the page before that would drop the request.
  const saved = () => page.waitForResponse((response) => response.url().includes('/recent-visits/settings') && response.request().method() === 'PUT' && response.ok())
  await Promise.all([saved(), page.getByRole('switch', { name: 'Keep a visit history' }).click()])
  await page.goto(`/w/${workspace}/recent`)
  await expect(page.getByText(/Visit history is paused/)).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(page.getByText(/History paused/)).toBeVisible()
  // Back on, so the account is left as it was found.
  await page.keyboard.press('Escape')
  await Promise.all([saved(), page.getByRole('button', { name: 'Resume' }).click()])
  await expect(page.getByText(/Visit history is paused/)).toBeHidden()
})
