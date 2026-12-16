import { randomUUID } from 'node:crypto'
import { request as newRequest, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * KB-PANEL: a ticket opened with Enter put the focus in the comment box at the end of the panel (every engine), so Tab
 * left the panel at once and nobody heard the title. Now the focus goes to the panel's heading, which names the ticket;
 * Tab goes on from the top of the panel; Escape closes it and gives the focus back to what opened it. A ticket opened with
 * the mouse takes the focus too, so typing lands in no field.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
let work = ''
let key = ''
const TITLE = 'Keyboard reaches this ticket'

test.beforeAll(async () => {
  const request = await newRequest.newContext({ baseURL: BASE })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-panel-focus ${randomUUID().slice(0, 6)}`)
  key = (await api.createTicket(project.id, TITLE)).key
  work = `/w/${workspaceId}/projects/${project.id}/work`
  await request.dispose()
})

async function openWithEnter(page: Page, layout: 'board' | 'list' | 'table') {
  await page.goto(`${work}?layout=${layout}`)
  const opener = page.getByRole('button', { name: `Open ${key}`, exact: true }).first()
  await opener.focus()
  await page.keyboard.press('Enter')
  const heading = page.getByRole('complementary', { name: 'Ticket detail' }).getByRole('heading', { level: 2, name: `${key} ${TITLE}` })
  await expect(heading).toBeFocused()
  return { opener, heading }
}

for (const layout of ['board', 'list', 'table'] as const) {
  test(`Enter on a ticket in the ${layout} focuses the panel's heading; Escape gives the focus back`, async ({ page }) => {
    await logIn(page, accountA.email)
    const { opener } = await openWithEnter(page, layout)
    // Tab goes on from the top of the panel (the ticket's key, which copies it; Back shows only on a phone), not out of it
    // and not to the comment box at its end.
    await page.keyboard.press('Tab')
    await expect(page.getByRole('complementary', { name: 'Ticket detail' }).getByRole('button', { name: key, exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('complementary', { name: 'Ticket detail' })).toBeHidden()
    await expect(opener).toBeFocused()
  })
}

test('a ticket opened with the mouse takes the focus, so typing lands in no field', async ({ page }) => {
  await logIn(page, accountA.email)
  await page.goto(`${work}?layout=board`)
  await page.getByRole('button', { name: `Open ${key}`, exact: true }).first().click()
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })
  await expect(panel.getByRole('heading', { level: 2, name: `${key} ${TITLE}` })).toBeFocused()
  await page.keyboard.type('xyz')
  await expect(panel.getByRole('textbox', { name: 'Write a comment' })).toHaveValue('')
})
