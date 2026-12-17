import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-148, PFI-149: what a unit test cannot show. The phone shortcut, the commands on the open Ticket, Ctrl/Cmd+Alt+K in the real
// editor, where the focus goes after Quick jump, and the phone page of the recent visits.

const palette = (page: Page) => page.getByRole('combobox', { name: 'Where to go, or what to find' })

test('on a phone the Home shortcut opens Quick jump over the whole screen, and Escape closes it', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}`)
  const shortcut = page.locator('.mobile-shortcuts').getByRole('button', { name: 'Quick jump' })
  await expect(shortcut).toBeVisible()
  // The shortcut follows "Recent visits".
  await expect(page.locator('.mobile-shortcuts > *').filter({ hasText: /Recent visits|Quick jump/ })).toHaveText(['Recent visits', 'Quick jump'])
  await shortcut.click()
  const box = palette(page)
  await expect(box).toBeFocused()
  const dialog = page.getByRole('dialog')
  const size = await dialog.boundingBox()
  expect(size?.width ?? 0).toBeGreaterThanOrEqual(388)
  expect(size?.height ?? 0).toBeGreaterThanOrEqual(840)
  await page.keyboard.press('Escape')
  await expect(box).toBeHidden()
  // The top search button still opens the search page, not Quick jump.
  await page.getByRole('link', { name: /search/i }).first().click()
  await expect(page).toHaveURL(/\/search/)
})

test('Change status and Change assignee reach the real controls of the open Ticket', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const project = await owner.createProject(workspace, `e2e-qj-${randomUUID().slice(0, 8)}`)
  const ticket = await owner.createTicket(project.id, `e2e-qj-ticket-${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = page.locator('.detail-panel')
  await expect(panel.getByText(ticket.key).first()).toBeVisible()

  await page.keyboard.press('Control+k')
  await expect(page.getByText(`Current Ticket · ${ticket.key}`)).toBeVisible()
  await page.getByRole('option', { name: /Change status/ }).click()
  await expect(palette(page)).toBeHidden()
  // The State menu of the panel is open on its own control.
  const trigger = panel.locator('.state-trigger').first()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')

  await page.keyboard.press('Control+k')
  await page.getByRole('option', { name: /Change assignee/ }).click()
  await expect(palette(page)).toBeHidden()
  await expect(panel.getByLabel('Assignee')).toBeFocused()
})

test('Ctrl+K in the editor belongs to the editor and Ctrl+Alt+K opens Quick jump from there', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-qj-${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const editor = page.getByRole('textbox', { name: /message/i }).first()
  await editor.click()
  await page.keyboard.press('Control+k')
  await expect(palette(page)).toBeHidden()
  await expect(editor).toBeFocused()
  await page.keyboard.press('Control+Alt+k')
  await expect(palette(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(palette(page)).toBeHidden()
  // The focus goes back to the editor it came from.
  await expect(editor).toBeFocused()
})

test('after Quick jump the focus is back where it was, or in what the command opened, and Back returns', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/inbox`)
  const railButton = page.getByRole('button', { name: 'Open quick jump (Ctrl K)' })
  // Closed with no action: the opener has the focus again. The palette is a chunk of its own, drawn when it is in: Escape and the click
  // outside are for the open palette, so each waits for it (made before it is there, they would close nothing and it would open after).
  await railButton.click()
  await expect(palette(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(railButton).toBeFocused()
  // An outside click closes it too and does not run anything.
  await railButton.click()
  await expect(palette(page)).toBeVisible()
  await page.mouse.click(5, 5)
  await expect(palette(page)).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/inbox$`))
  // A command that opens a dialog hands the focus to it; closing that dialog does not leave the focus on the page's body.
  await railButton.click()
  await palette(page).fill('keyboard shortcuts')
  await page.getByRole('option', { name: /Show keyboard shortcuts/ }).click()
  const help = page.getByRole('dialog')
  await expect(help).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
  await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true)
  // A place command moves on, and Back returns to the screen the palette was opened on.
  await railButton.click()
  await page.getByRole('option', { name: /My Work/ }).click()
  await expect(page).toHaveURL(/\/my-work/)
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/inbox$`))
})

test('the Recent visits page fits a phone and its rows can be removed', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const name = `e2e-phone-recent-${randomUUID().slice(0, 8)}-with-a-rather-long-project-name-that-must-wrap`
  const project = await owner.createProject(workspace, name)
  await logIn(page, accountA.email)
  const sent = await request.post('/v1/recent-visits', {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1' },
    data: { kind: 'PROJECT', targetId: project.id },
  })
  expect(sent.status()).toBe(204)
  await page.goto(`/w/${workspace}/recent`)
  const row = page.getByRole('link', { name: new RegExp(name.slice(0, 30)) })
  await expect(row).toBeVisible()
  const width = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, window: window.innerWidth }))
  expect(width.page).toBeLessThanOrEqual(width.window)
  const remove = page.getByRole('button', { name: /^Remove .* from history$/ }).first()
  await expect(remove).toBeVisible()
  const [r, x] = [await row.boundingBox(), await remove.boundingBox()]
  expect((x?.x ?? 0) + (x?.width ?? 0)).toBeLessThanOrEqual(390)
  expect(x?.width ?? 0).toBeGreaterThanOrEqual(24)
  expect(r?.width ?? 0).toBeGreaterThan(100)
  await remove.click()
  await expect(row).toBeHidden()
})
