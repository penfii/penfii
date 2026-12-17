import { randomUUID } from 'node:crypto'
import { request as newRequest, type Locator, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * X2-08, the lead's check of c4b2f5f with real keys: a select that saves at once saves what the person chose, at once, and
 * nothing they only browsed past. For one ticket property (Priority) and one project role:
 *   (b) closed, arrow keys: nothing is sent, a note says Enter saves; Enter sends exactly one write, without leaving it;
 *   (a) list opened with Space, an arrow key, Enter: exactly one write at once, where the engine picks from the open list;
 *   (d) list opened with Space, an arrow key, Escape: nothing, the saved value is shown again, and the panel stays open
 *       (except in Chromium, whose list takes the highlighted option on Escape: see the case);
 *   (c) the mouse's pick (Playwright's selectOption: the change without a key): exactly one write at once.
 * A case that should send nothing is followed by one that waits for exactly one write, so a late write would be counted.
 *
 * Where Playwright drives the native list: Chromium picks from it with the keys and the page sees none of them. WebKit
 * opens no list on Space, so its arrow keys browse and Enter saves. Headless Firefox sends the list's keys to the page
 * but never the change, so a pick from its open list cannot be made here: (a) then shows the old value and sends nothing.
 * Firefox's real sequence (ArrowDown, Enter, then the change) is checked in design/useChosenSelect.test.tsx.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
let ticketPanel = ''
let settings = ''
let memberName = ''

test.beforeAll(async () => {
  const request = await newRequest.newContext({ baseURL: BASE })
  const memberContext = await newRequest.newContext({ baseURL: BASE })
  const api = await apiAs(request, accountA.email)
  const member = await (await apiAs(memberContext, accountB.email)).me()
  memberName = member.displayName
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-select-keys ${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, 'Keys choose, browsing does not')
  const granted = await api.request.fetch(`/v1/projects/${project.id}/grants/${member.id}`, {
    method: 'PUT', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { role: 'ADMIN' },
  })
  expect(granted.ok(), await granted.text()).toBe(true)
  ticketPanel = `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`
  settings = `/w/${workspaceId}/projects/${project.id}/settings`
  await request.dispose()
  await memberContext.dispose()
})

/** Counts the writes a control sends, and checks the four cases on it. */
async function checkCases(page: Page, browserName: string, select: Locator, isWrite: (method: string, path: string) => boolean) {
  const writes: string[] = []
  page.on('request', (request) => {
    if (isWrite(request.method(), new URL(request.url()).pathname)) writes.push(request.method())
  })
  const note = page.getByRole('status').filter({ hasText: 'Press Enter to save' })
  const sent = (count: number) => expect.poll(() => writes.length, { message: `exactly ${count} write(s) so far` }).toBe(count)
  // The chosen value is shown while its save runs, and the select takes no key until it is over (SEL-2): a case that saved is
  // waited out before the next one sends keys. The select is held (disabled, or aria-disabled while it has the focus) from the
  // moment the save starts until its reads are done, but the page draws that a moment after the key. A poll made in between
  // finds an enabled select, passes at once, and the next case sends its keys to a select that takes none. So a save is armed
  // before its key: an observer sees every change of the two attributes, and `settled` waits for the select to have been held
  // and let go again.
  const arm = () => select.evaluate((element) => {
    const slot = element as HTMLSelectElement & { savedAndReleased?: Promise<void> }
    slot.savedAndReleased = new Promise<void>((resolve) => {
      let held = false
      const observer = new MutationObserver(() => {
        if (slot.disabled || slot.getAttribute('aria-disabled') === 'true') held = true
        else if (held) { observer.disconnect(); resolve() }
      })
      observer.observe(slot, { attributes: true, attributeFilter: ['disabled', 'aria-disabled'] })
    })
  })
  const settled = async () => {
    await select.evaluate(async (element) => {
      const slot = element as HTMLSelectElement & { savedAndReleased?: Promise<void> }
      await slot.savedAndReleased
      slot.savedAndReleased = undefined
    })
    await expect(select).toBeEnabled()
    await expect(select).not.toHaveAttribute('aria-disabled', 'true')
  }

  // (b) Closed: the arrow keys browse; nothing is saved and the note says how to save; Enter saves once, still in it.
  await select.focus()
  const before = await select.inputValue()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  const browsed = await select.inputValue()
  expect(browsed, 'the arrow keys moved the closed select').not.toBe(before)
  await expect(note).toBeVisible()
  // Shown where it is, not clipped by the row or cell around it (hit-tested: a check of visibility alone would pass).
  // The note may wrap: its first line box is tested (the middle of the whole box can fall between the lines).
  expect(await note.evaluate((element) => { const r = element.getClientRects()[0]; if (!r) return false; const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.width > 0 && (at === element || element.contains(at)) }), 'the note is not covered or clipped').toBe(true)
  await arm()
  await page.keyboard.press('Enter')
  await sent(1)
  await settled()
  await expect(select).toBeFocused()
  await expect(select).toHaveValue(browsed)
  await expect(note).toHaveCount(0)

  // (a) Opened with Space: an arrow key and Enter pick; that pick is saved at once, without leaving the select.
  const above = await select.evaluate((element: HTMLSelectElement) => element.options[element.selectedIndex - 1]?.value ?? '')
  // Headless Firefox never sends the change for a pick from its open list (see the comment above).
  const picks = browserName !== 'firefox'
  if (picks) await arm()
  await page.keyboard.press(' ')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  if (!picks) test.info().annotations.push({ type: 'engine', description: 'headless Firefox makes no pick from the open list; (a) is checked in useChosenSelect.test.tsx' })
  const picked = picks ? above : browsed
  await expect(select).toHaveValue(picked)
  await sent(picks ? 2 : 1)
  await settled()
  await expect(select).toBeFocused()
  const afterPick = writes.length

  // (d) Opened with Space, an arrow key, Escape: nothing is saved and the saved value is shown. Chromium's list (headless
  // shell and full Chromium alike) instead takes the highlighted option on Escape and sends the page the same change as a
  // pick, with no key: the page cannot tell them apart, and (a) must save at once, so there it is saved once, as a pick.
  const below = await select.evaluate((element: HTMLSelectElement) => element.options[element.selectedIndex + 1]?.value ?? '')
  await page.keyboard.press(' ')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Escape')
  const escapeTakes = browserName === 'chromium'
  if (escapeTakes) test.info().annotations.push({ type: 'engine', description: "Chromium's list takes the highlighted option on Escape" })
  const kept = escapeTakes ? below : picked
  // The Escape closed the list only: the screen it is on (the ticket panel) is still open.
  await expect(select).toBeVisible()
  await expect(select).toHaveValue(kept)
  await page.keyboard.press('Tab')
  await expect(select).toHaveValue(kept)
  const afterEscape = afterPick + (escapeTakes ? 1 : 0)

  // (c) The mouse's pick: saved at once. Its count also shows that (d) sent nothing, even late.
  const other = await select.evaluate((element: HTMLSelectElement, current) => [...element.options].find((option) => option.value !== current && !option.disabled)?.value ?? '', kept)
  await arm()
  await select.selectOption(other)
  await sent(afterEscape + 1)
  await settled()
  await expect(select).toHaveValue(other)

  // (e) SEL-1: an arrow key, Escape, the same arrow key, Enter: one write. WebKit sent no change for the second key (the
  // page had put the saved value back, and WebKit moves to the value it last reported without telling the page).
  await select.focus()
  const key = await select.evaluate((element: HTMLSelectElement) => (element.selectedIndex < element.options.length - 1 ? 'ArrowDown' : 'ArrowUp'))
  const saved = await select.inputValue()
  await page.keyboard.press(key)
  await page.keyboard.press('Escape')
  await expect(select).toHaveValue(saved)
  await page.keyboard.press(key)
  await expect(note).toBeVisible()
  await page.keyboard.press('Enter')
  await sent(afterEscape + 2)
  await expect(select).not.toHaveValue(saved)
}

test('a ticket property saves the value chosen with the keys or the mouse at once, and nothing browsed or dismissed', async ({ page, browserName }) => {
  await logIn(page, accountA.email)
  await page.goto(ticketPanel)
  const priority = page.getByRole('complementary', { name: 'Ticket detail' }).getByRole('combobox', { name: 'Priority' })
  await expect(priority).toBeVisible()
  await checkCases(page, browserName, priority, (method, path) => method === 'PATCH' && /^\/v1\/tickets\/[^/]+$/.test(path))
})

test('a project role saves the role chosen with the keys or the mouse at once, and nothing browsed or dismissed', async ({ page, browserName }) => {
  await logIn(page, accountA.email)
  await page.goto(settings)
  const role = page.getByRole('combobox', { name: `${memberName}: Role` })
  await expect(role).toBeVisible()
  await checkCases(page, browserName, role, (method, path) => method === 'PUT' && /^\/v1\/projects\/[^/]+\/grants\/[^/]+$/.test(path))
})

/** A project in which the second account is an Editor: its row has the role select and the two ability checkboxes. */
async function projectWithEditor(): Promise<string> {
  const request = await newRequest.newContext({ baseURL: BASE })
  const memberContext = await newRequest.newContext({ baseURL: BASE })
  const api = await apiAs(request, accountA.email)
  const member = await (await apiAs(memberContext, accountB.email)).me()
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-select-row ${randomUUID().slice(0, 6)}`)
  const granted = await api.request.fetch(`/v1/projects/${project.id}/grants/${member.id}`, {
    method: 'PUT', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { role: 'EDITOR' },
  })
  expect(granted.ok(), await granted.text()).toBe(true)
  await request.dispose()
  await memberContext.dispose()
  return `/w/${workspaceId}/projects/${project.id}/settings`
}
const grantWrite = (url: string) => new URL(url).pathname.match(/^\/v1\/projects\/[^/]+\/grants\/[^/]+$/) !== null

// SEL-2: the role just chosen is shown while it is saved; only a refusal shows the saved one again.
test('a role stays shown while it is saved, and the saved one is shown again when the save is refused', async ({ page, expectProblem, allowProblem }) => {
  const url = await projectWithEditor()
  await logIn(page, accountA.email)
  await page.goto(url)
  const role = page.getByRole('combobox', { name: `${memberName}: Role` })
  await expect(role).toHaveValue('EDITOR')

  // The save is held: the chosen role is what the select shows while it waits.
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route((address) => grantWrite(address.href), async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    await held
    return route.continue()
  })
  await role.selectOption('VIEWER')
  await expect(role).toHaveValue('VIEWER')
  await page.waitForTimeout(300)
  await expect(role).toHaveValue('VIEWER')
  release()
  await expect(role).toBeEnabled()
  await expect(role).toHaveValue('VIEWER')
  await page.unroute((address) => grantWrite(address.href))

  // Refused: the saved role is shown again.
  expectProblem(/^500 PUT .*\/grants\//)
  allowProblem(/status of 500/)
  await page.route((address) => grantWrite(address.href), (route) => route.request().method() === 'PUT'
    ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'e2e' }) })
    : route.continue())
  await role.selectOption('EDITOR')
  await expect(role).toHaveValue('VIEWER')
})

// SEL-3: Tab from a browsed role goes to the row's checkbox; the saved role has none, and the focus stays in the row.
test('the focus stays in the row when the saved role takes away the checkbox that has it', async ({ page }) => {
  const url = await projectWithEditor()
  await logIn(page, accountA.email)
  await page.goto(url)
  const role = page.getByRole('combobox', { name: `${memberName}: Role` })
  const row = page.getByRole('row').filter({ has: role })
  await expect(row.getByRole('checkbox')).toHaveCount(2)
  // The save is held until the focus is seen on the checkbox: the order is made, not timed.
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route((address) => grantWrite(address.href), async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    await held
    return route.continue()
  })
  await role.focus()
  await page.keyboard.press('ArrowDown')
  await expect(role).toHaveValue('VIEWER')
  await page.keyboard.press('Tab')
  await expect(row.getByRole('checkbox').first()).toBeFocused()
  release()
  await expect(row.getByRole('checkbox')).toHaveCount(0)
  await expect(role).toBeFocused()
})
