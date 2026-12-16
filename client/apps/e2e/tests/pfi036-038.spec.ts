import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

const HEADERS = { 'x-penfii-client': '1' }
const stamp = () => `${Date.now()}-${Math.floor(Math.random() * 1000)}`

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
    const menu = panel.getByRole('listbox', { name: 'Commands' })
    await expect(menu).toBeVisible()
    const first = await menu.locator('[role="option"][aria-selected="true"]').textContent()
    await page.keyboard.press('ArrowDown')
    await expect(menu.locator('[role="option"][aria-selected="true"]')).not.toHaveText(first ?? '')
    await page.screenshot({ path: testInfo.outputPath('pfi036-slash-menu.png') })
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(panel).toBeVisible()
    await page.keyboard.press('Backspace')

    const source = '## Steps\n\n- Open **settings**\n- [x] Checked by hand\n'
    await editor.fill(source)
    await panel.getByRole('tab', { name: 'Preview' }).click()
    await expect(panel.getByRole('heading', { name: 'Steps' })).toBeVisible()
    await expect(panel.locator('[role="tabpanel"] strong')).toHaveText('settings')

    // Closing keeps the draft (with its formatting); Reopen brings it back as it was.
    await panel.getByRole('button', { name: 'Go back', exact: true }).click()
    await expect(panel).toHaveCount(0)
    const notice = page.getByText('Ticket draft kept')
    await expect(notice).toBeVisible()
    await page.getByRole('button', { name: 'Reopen' }).click()
    const reopened = page.getByRole('complementary', { name: 'Create ticket' })
    await expect(reopened.getByRole('status').filter({ hasText: 'Restored the draft you were writing' })).toBeVisible()
    await expect(reopened.getByLabel('Title *')).toHaveValue(title)
    const restored = reopened.getByRole('textbox', { name: 'Description' })
    await expect(restored).toHaveValue(source)
    await page.screenshot({ path: testInfo.outputPath('pfi036-restored-draft.png') })

    await reopened.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page.getByRole('complementary', { name: 'Create ticket' })).toHaveCount(0)
    let created: { id: string } | undefined
    await expect.poll(async () => {
      created = (await api.board(project.id)).columns.flatMap((column) => column.tickets).find((ticket) => ticket.title === title)
      return created !== undefined
    }).toBe(true)
    const stored = await api.ticket(created!.id)
    expect(stored.descriptionMd).toBe(source)

    // Read back in the Ticket panel, the formatting is there.
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${created!.id}`)
    const read = page.locator('.ticket-description-read')
    await expect(read.locator('h2')).toHaveText('Steps')
    await expect(read.locator('strong')).toHaveText('settings')
    await page.screenshot({ path: testInfo.outputPath('pfi036-created-ticket.png') })
  })
})

test.describe('PFI-036 Enter inside the description', () => {
  test('Enter chooses a reference, and Ctrl+Enter in Write creates exactly once', async ({ page, request }, testInfo) => {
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
    const ticketsNamed = async () => (await api.board(project.id)).columns.flatMap((column) => column.tickets).filter((ticket) => ticket.title === title).length

    await editor.fill('@zz-no-ticket-has-this')
    const menu = panel.getByRole('listbox')
    await expect(menu).toContainText('Nothing found.')
    await editor.press('Enter')
    await expect(editor).toHaveValue('@zz-no-ticket-has-this')
    await editor.fill(`@${target.key}`)
    await expect(menu.getByRole('option', { name: /e2e-pfi036 target/ })).toBeVisible()
    await editor.press('Enter')
    await expect(menu).toHaveCount(0)
    await expect(editor).toHaveValue(new RegExp(`penfii:ticket/${target.id}`))
    const source = `${await editor.inputValue()}\n[docs](https://example.com/pfi036)\n`
    await editor.fill(source)
    await panel.getByRole('tab', { name: 'Preview' }).click()
    await expect(panel.getByRole('link', { name: 'docs' })).toBeVisible()
    await page.keyboard.press('Control+Enter')
    expect(await ticketsNamed()).toBe(0)
    await page.screenshot({ path: testInfo.outputPath('pfi036-enter-not-submitted.png') })

    await panel.getByRole('tab', { name: 'Write' }).click()
    await editor.press('Control+Enter')
    await expect(panel).toHaveCount(0)
    await expect.poll(ticketsNamed).toBe(1)
    const created = (await api.board(project.id)).columns.flatMap((column) => column.tickets).find((ticket) => ticket.title === title)!
    // The box shows the ticket's name; what is stored is the neutral form (M38).
    expect((await api.ticket(created.id)).descriptionMd).toBe(source.replace(/\[[^\]]*\]\(penfii:ticket\//, '[#](penfii:ticket/'))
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
