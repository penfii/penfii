import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'

/**
 * X2-08: a closed native select changes its value on every arrow key (Firefox; Chrome on Windows), and the ticket panel
 * saved each one: browsing walked the ticket through the states and priorities, each change recorded and notified. Now
 * the State is a menu that saves only the State pressed, and a property select saves once, on Enter or when it is left.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
let panel = ''
let board = ''
const TITLE = 'Browsing does not save'

test.beforeAll(async () => {
  const request = await newRequest.newContext({ baseURL: BASE })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-select-browse ${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, TITLE)
  panel = `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`
  board = `/w/${workspaceId}/projects/${project.id}/work`
  // Enough rows for the Table to reach the bottom of a low window.
  for (let i = 0; i < 14; i += 1) await api.createTicket(project.id, `Row ${String(i)}`)
  await request.dispose()
})

test('arrow keys on the Priority select save nothing; leaving it saves the shown value once; the State is a menu', async ({ page }) => {
  await logIn(page, accountA.email)
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() !== 'GET' && /\/v1\/tickets\/[^/]+(\/status)?$/.test(new URL(request.url()).pathname)) writes.push(request.method())
  })
  await page.goto(panel)
  const detail = page.getByRole('complementary', { name: 'Ticket detail' })
  const priority = detail.getByRole('combobox', { name: 'Priority' })
  await priority.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  // Where the engine browses a closed select (Firefox, Chromium off macOS), it now shows another priority: none was sent.
  const shown = await priority.inputValue()
  expect(writes).toEqual([])
  // Leaving the select saves what it shows, once; an engine that did not browse has nothing to save.
  await page.keyboard.press('Tab')
  if (shown === '') await expect(priority).toHaveValue('')
  else await expect.poll(() => writes.length).toBe(1)
  const sent = writes.length

  // The State: a button that opens the menu; arrow keys on it change nothing.
  const state = detail.getByRole('button', { name: /^Change state: / }).first()
  await state.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  expect(writes).toHaveLength(sent)
})

test('the State menu is whole where it opens: in the head of the panel and on the lowest row of the Table', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 })
  await logIn(page, accountA.email)
  await page.goto(panel)
  await page.locator('header.ticket-panel-head button.state-trigger').click()
  await expectReachable(page.locator('.state-choices button'))
  await page.keyboard.press('Escape')

  await page.goto(`${board}?layout=table`)
  const triggers = page.locator('button.state-trigger')
  await expect(triggers.nth(10)).toBeAttached()
  const lowest = await triggers.evaluateAll((all) => all.reduce((last, trigger, index) => {
    const box = trigger.getBoundingClientRect()
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    return top !== null && trigger.contains(top) ? index : last
  }, -1))
  expect(lowest).toBeGreaterThan(0)
  const box = await triggers.nth(lowest).boundingBox()
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
  await expectReachable(page.locator('.state-choices button'))
})
