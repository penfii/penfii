import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

const HEADERS = { 'x-penfii-client': '1' }
const stamp = () => `${Date.now()}-${Math.floor(Math.random() * 1000)}`

/** Types `/<command>` on the current empty line and picks the highlighted item with the keyboard. */
async function slash(page: Page, command: string, title: string) {
  await page.keyboard.type(`/${command}`)
  const menu = page.locator('.bn-suggestion-menu')
  await expect(menu.locator('.bn-suggestion-menu-item[aria-selected="true"]')).toHaveText(new RegExp(title))
  await page.keyboard.press('Enter')
  await expect(menu).toHaveCount(0)
}

test.describe('PFI-036 a new Ticket\'s description', () => {
  test('has the / menu, keeps its formatting in the draft across closing, and is created with it', async ({ page, request }, testInfo) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-pfi036 ${stamp()}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`)
    const panel = page.getByRole('complementary', { name: 'Create ticket' })
    const title = `e2e-pfi036 formatted ${stamp()}`
    await panel.getByLabel('Title *').fill(title)
    const editor = panel.getByRole('textbox', { name: 'Description' })
    await editor.click()

    // `/` on an empty line opens the menu; the arrow keys move through it; Esc closes it and leaves the form open.
    await page.keyboard.type('/')
    const menu = page.locator('.bn-suggestion-menu')
    await expect(menu).toBeVisible()
    const first = await menu.locator('.bn-suggestion-menu-item[aria-selected="true"]').textContent()
    await page.keyboard.press('ArrowDown')
    await expect(menu.locator('.bn-suggestion-menu-item[aria-selected="true"]')).not.toHaveText(first ?? '')
    await page.screenshot({ path: testInfo.outputPath('pfi036-slash-menu.png') })
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(panel).toBeVisible()
    await page.keyboard.press('Backspace')

    await slash(page, 'heading 2', 'Heading 2')
    await page.keyboard.type('Steps')
    await page.keyboard.press('Enter')
    await slash(page, 'bullet', 'Bullet List')
    await page.keyboard.type('Open ')
    await page.keyboard.press('Control+B')
    await page.keyboard.type('settings')
    await page.keyboard.press('Control+B')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await slash(page, 'check', 'Check List')
    await page.keyboard.type('Checked by hand')
    await expect(editor.locator('h2')).toHaveText('Steps')
    await expect(editor.locator('strong')).toHaveText('settings')

    // Closing keeps the draft (with its formatting); Reopen brings it back as it was.
    await panel.getByRole('button', { name: 'Cancel' }).click()
    await expect(panel).toHaveCount(0)
    const notice = page.getByText('Ticket draft kept')
    await expect(notice).toBeVisible()
    await page.getByRole('button', { name: 'Reopen' }).click()
    const reopened = page.getByRole('complementary', { name: 'Create ticket' })
    await expect(reopened.getByRole('status').filter({ hasText: 'Restored the draft you were writing' })).toBeVisible()
    await expect(reopened.getByLabel('Title *')).toHaveValue(title)
    const restored = reopened.getByRole('textbox', { name: 'Description' })
    await expect(restored.locator('h2')).toHaveText('Steps')
    await expect(restored.locator('strong')).toHaveText('settings')
    await expect(restored).toContainText('Checked by hand')
    await page.screenshot({ path: testInfo.outputPath('pfi036-restored-draft.png') })

    await reopened.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page.getByRole('complementary', { name: 'Create ticket' })).toHaveCount(0)
    let created: { id: string } | undefined
    await expect.poll(async () => {
      created = (await api.board(project.id)).columns.flatMap((column) => column.tickets).find((ticket) => ticket.title === title)
      return created !== undefined
    }).toBe(true)
    const stored = await api.ticket(created!.id)
    expect(stored.description).toMatchObject({ schema: 'penfii.doc', version: 1 })
    const saved = JSON.stringify(stored.description)
    for (const part of ['"type":"heading"', '"level":2', '"type":"bulletListItem"', '"bold":true', '"type":"checkListItem"', 'Checked by hand']) expect(saved).toContain(part)

    // Read back in the Ticket panel, the formatting is there.
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${created!.id}`)
    const read = page.locator('.ticket-description-read')
    await expect(read.locator('h2')).toHaveText('Steps')
    await expect(read.locator('strong')).toHaveText('settings')
    await page.screenshot({ path: testInfo.outputPath('pfi036-created-ticket.png') })
  })
})

test.describe('PFI-036 Enter inside the description', () => {
  test('in the Ticket picker and in the link box inserts there and does not create the Ticket; Ctrl+Enter then keeps both', async ({ page, request }, testInfo) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-pfi036 ${stamp()}`)
    const target = await api.createTicket(project.id, `e2e-pfi036 target ${stamp()}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`)
    const panel = page.getByRole('complementary', { name: 'Create ticket' })
    const title = `e2e-pfi036 enter ${stamp()}`
    await panel.getByLabel('Title *').fill(title)
    const editor = panel.getByRole('textbox', { name: 'Description' })
    await editor.click()
    const ticketsNamed = async () => (await api.board(project.id)).columns.flatMap((column) => column.tickets).filter((ticket) => ticket.title === title).length

    // `/` → Ticket → a search with no match: Enter picks nothing and submits nothing.
    await slash(page, 'reference a ticket', 'Reference a Ticket')
    const picker = page.getByRole('dialog', { name: 'Choose a Ticket' })
    const search = picker.getByRole('searchbox', { name: 'Choose a Ticket' })
    // The list is loaded once the target can be found (an empty search shows only the first 50 Tickets, which in a
    // Workspace with more need not include a new one).
    await search.fill(target.key)
    await expect(picker.getByText(target.key, { exact: false })).toBeVisible()
    await search.fill('zz-no-ticket-has-this')
    await expect(picker.getByRole('listitem')).toHaveCount(0)
    await search.press('Enter')
    await expect(picker).toBeVisible()
    // Then a search that matches: Enter inserts the reference, the picker closes, and the form is still open.
    await search.fill(target.key)
    await search.press('Enter')
    await expect(picker).toHaveCount(0)
    await expect(editor.locator('.doc-chip-ticket')).toContainText(target.key)
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('status').filter({ hasText: /created/ })).toHaveCount(0)
    expect(await ticketsNamed()).toBe(0)

    // The link box (the formatting toolbar's link button on selected text) is a form of its own: Enter there makes the
    // link and creates nothing.
    // The caret is back in the editor after the reference.
    await page.keyboard.press('Enter')
    await page.keyboard.type('docs')
    await expect(editor.locator('p').last()).toHaveText('docs')
    await page.keyboard.press('Shift+Home')
    await page.locator('.bn-formatting-toolbar [data-test="createLink"]').click()
    const url = page.getByPlaceholder('Edit URL')
    await expect(url).toBeVisible()
    await url.fill('https://example.com/pfi036')
    await url.press('Enter')
    await expect(editor.locator('a[href="https://example.com/pfi036"]')).toHaveText('docs')
    await expect(panel).toBeVisible()
    expect(await ticketsNamed()).toBe(0)
    await page.screenshot({ path: testInfo.outputPath('pfi036-enter-not-submitted.png') })

    // Ctrl+Enter in the text creates the Ticket once, with the reference and the link (ProseMirror marks an Enter it
    // has no command for as handled, so this goes through the real editor, not only through the form).
    await editor.press('Control+Enter')
    await expect(page.getByRole('complementary', { name: 'Create ticket' })).toHaveCount(0)
    await expect.poll(ticketsNamed).toBe(1)
    const created = (await api.board(project.id)).columns.flatMap((column) => column.tickets).find((ticket) => ticket.title === title)!
    const saved = JSON.stringify((await api.ticket(created.id)).description)
    expect(saved).toContain(`"id":"${target.id}"`)
    expect(saved).toContain('"type":"reference"')
    expect(saved).toContain('https://example.com/pfi036')
  })
})

test.describe('PFI-038 push on this device', () => {
  async function openSettings(page: Page, workspaceId: string) {
    await page.goto(`/w/${workspaceId}/settings/notifications`)
    const region = page.getByRole('region', { name: 'Push notifications' })
    await expect(region).toBeVisible()
    await expect(region).toHaveAttribute('aria-busy', 'false')
    return region
  }

  test('a server without a VAPID key says push is not set up, with the switch off and unusable', async ({ page, request }, testInfo) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const key = (await (await request.fetch('/v1/push/vapid-public-key', { headers: HEADERS })).json()) as { configured: boolean }
    test.skip(key.configured, 'the stack has a VAPID key')
    await logIn(page, accountA.email)
    const region = await openSettings(page, workspaceId)
    const note = region.getByRole('note')
    await expect(note).toContainText('Push notifications are not set up on this server')
    await expect(note).toContainText('PENFII_VAPID_PRIVATE_KEY')
    await expect(note).toContainText('ask your administrator')
    const toggle = region.getByRole('switch', { name: 'Receive push notifications on this device' })
    await expect(toggle).toBeDisabled()
    await expect(toggle).not.toBeChecked()
    await expect(region.getByRole('alert')).toHaveCount(0)
    await region.screenshot({ path: testInfo.outputPath('pfi038-not-configured.png') })
  })

  test('a server with a VAPID key offers the switch, and a failed lookup is an error with a retry', async ({ page, request, allowProblem }, testInfo) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const key = (await (await request.fetch('/v1/push/vapid-public-key', { headers: HEADERS })).json()) as { configured: boolean }
    test.skip(!key.configured, 'the stack has no VAPID key (PENFII_VAPID_PRIVATE_KEY)')
    await logIn(page, accountA.email)
    // A headless browser answers "denied" for notifications: the card says how to unblock them and offers no switch.
    const blocked = await openSettings(page, workspaceId)
    const unsupportedHere = blocked.getByText('This browser does not support push notifications.')
    const deniedText = blocked.getByText(/Notifications are blocked in this browser/)
    await expect(deniedText.or(unsupportedHere).or(blocked.getByRole('switch')).first()).toBeVisible()
    if (await deniedText.isVisible()) {
      await expect(blocked.getByRole('switch')).toHaveCount(0)
      await blocked.screenshot({ path: testInfo.outputPath('pfi038-configured-denied.png') })
    }
    // The browser has not been asked yet: the switch is offered (permission is asked only from its click).
    await page.addInitScript(() => {
      Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true })
    })
    const region = await openSettings(page, workspaceId)
    const toggle = region.getByRole('switch', { name: 'Receive push notifications on this device' })
    const unsupported = region.getByText('This browser does not support push notifications.')
    await expect(toggle.or(unsupported).first()).toBeVisible()
    test.skip(await unsupported.isVisible(), 'this engine has no Push API here')
    await expect(toggle).toBeEnabled()
    await expect(region.getByRole('status')).toHaveText('Push is off on this device. Turning it on asks the browser for permission.')
    await expect(region.getByRole('note')).toHaveCount(0)
    await region.screenshot({ path: testInfo.outputPath('pfi038-configured-off.png') })

    // The key cannot be read (the server is down for a moment): an error with a retry, never "not set up".
    allowProblem(/vapid-public-key|503/)
    await page.route('**/v1/push/vapid-public-key', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"unavailable"}' }))
    const failed = await openSettings(page, workspaceId)
    const alert = failed.getByRole('alert')
    await expect(alert).toContainText('Could not check whether push notifications are available.')
    await expect(failed.getByText('Push notifications are not set up on this server')).toHaveCount(0)
    await expect(failed.getByRole('switch')).toHaveCount(0)
    await failed.screenshot({ path: testInfo.outputPath('pfi038-lookup-error.png') })
    await page.unroute('**/v1/push/vapid-public-key')
    await alert.getByRole('button', { name: 'Try again' }).click()
    await expect(failed.getByRole('switch', { name: 'Receive push notifications on this device' })).toBeEnabled()
    await expect(failed.getByRole('alert')).toHaveCount(0)
  })
})
