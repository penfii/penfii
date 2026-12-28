import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// S2 (phone pass): on a phone a message's "Message actions" sheet closes before "Create ticket" has navigated, and the
// sheet's own Back undoes the move: the person taps and nothing happens. Every item of the menu does what it says by touch.

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
test.skip(({ browserName }) => browserName === 'firefox', 'Playwright does not emulate a mobile device in Firefox')

test('every item of the message actions sheet works by touch on a phone', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const project = await owner.createProject(workspace, `e2e phone menu ${randomUUID().slice(0, 4)}`)
  const channel = await owner.createChannel(workspace, `e2e-phone-menu-${randomUUID().slice(0, 5)}`)
  void project
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'A message to act on', threadRootId: null, replyToId: null },
  })
  expect(sent.ok()).toBe(true)
  await logIn(page, accountA.email)
  const address = `/w/${workspace}/c/${channel.conversationId}`
  await page.goto(address)
  const message = page.locator('.message', { hasText: 'A message to act on' })
  const open = async () => {
    await message.getByRole('button', { name: 'Message actions' }).tap()
    await expect(page.getByRole('menu', { name: 'Message actions' })).toBeVisible()
  }
  const item = (name: string | RegExp) => page.getByRole('menu', { name: 'Message actions' }).getByRole('menuitem', { name })

  // Create ticket: the form opens (it asks for the Project first in a channel of none) and the address says so.
  await open()
  await item(/ticket|work/i).first().tap()
  await expect(page).toHaveURL(/panel=ticket-new/)
  await expect(page.getByText('Choose the Project for the Ticket')).toBeVisible()
  await page.goBack()
  await page.goBack().catch(() => undefined)
  await page.goto(address)

  // Thread: the thread opens.
  await open()
  await item('Reply').tap()
  await expect(page).toHaveURL(/thread|\/t\//)
  await page.goto(address)

  // Copy, Save for later, Mark unread: each closes the sheet and leaves the screen where it was.
  for (const name of ['Copy text', /later/i, 'Mark unread from here']) {
    await open()
    await item(name).first().tap()
    await expect(page.getByRole('menu', { name: 'Message actions' })).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(address.replace(/\//g, '\\/')))
  }

  // Edit opens the edit box on the message; Delete asks first (and Cancel leaves the message).
  await page.goto(address)
  await open()
  await item('Edit').tap()
  await expect(message.locator('.edit-box')).toBeVisible()
  // The keyboard opens: the sheet does not take the focus back from the edit box (UI-3 H-2).
  await expect(message.locator('.edit-box').getByRole('textbox')).toBeFocused()
  // Its buttons stay inside its frame: the row of them is wider than the box on a narrow phone and wraps (UI-3 H-3).
  const frame = await message.locator('.edit-box .md-editor').boundingBox()
  for (const button of await message.locator('.edit-box .md-row-tools').getByRole('button').all()) {
    const at = await button.boundingBox()
    expect(at && frame && at.x >= frame.x && at.x + at.width <= frame.x + frame.width).toBe(true)
  }
  await page.goto(address)
  await open()
  await item('Delete').tap()
  const ask = page.getByRole('dialog').last()
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: /cancel|go back/i }).first().tap()
  await expect(message).toBeVisible()
})

// S3 (phone pass): a long channel name on the thread bar's Back button ends in an ellipsis before the "Thread" title.
test('the thread bar keeps a long channel name off its title on a phone', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-phone-bar-${randomUUID().slice(0, 5)}-a-very-long-channel-name-for-the-bar`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'Thread root for the bar', threadRootId: null, replyToId: null },
  })
  expect(sent.ok()).toBe(true)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await page.locator('.message', { hasText: 'Thread root for the bar' }).getByRole('button', { name: 'Message actions' }).tap()
  await page.getByRole('menu', { name: 'Message actions' }).getByRole('menuitem', { name: 'Reply' }).tap()
  const bar = page.locator('.mobile-bar').last()
  const title = bar.getByRole('heading')
  await expect(title).toHaveText('Thread')
  const back = await bar.locator('.mobile-back').boundingBox()
  const heading = await title.boundingBox()
  expect(back && heading && back.x + back.width <= heading.x).toBe(true)
  await expect(bar.locator('.mobile-back-label')).toHaveCSS('text-overflow', 'ellipsis')
})
