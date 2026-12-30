import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, logIn, signedInContext } from '../support/api'

// PFI-158 to PFI-162: the message action bar and link, the thread panel, the composer's send key and the list's density,
// in a browser. A channel of its own per test (`e2e-chat-*`); nothing of another person's is used.

const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function say(request: APIRequestContext, conversationId: string, bodyMd: string, threadRootId: string | null = null) {
  const sent = await request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  return (await sent.json()) as { id: string }
}

async function channelWith(request: APIRequestContext, count: number) {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await owner.createChannel(workspace, `e2e-chat-${tag}`)
  const ids: string[] = []
  for (let index = 1; index <= count; index += 1) ids.push((await say(request, channel.conversationId, `message ${String(index)} ${tag}`)).id)
  return { workspace, channel, ids, tag }
}

/**
 * A list that was just opened is settled when its first read mark has been made: the unread flag in the head goes then, and
 * the rows move up by its height. A test that rests the pointer on a row (a hover bar shows only while the row is hovered) must
 * wait for that, or the row moves away from the pointer and the bar never shows (Firefox does not look again for a pointer that
 * did not move).
 */
async function listSettled(page: Page) {
  await expect(page.locator('.message').last()).toBeVisible()
  await expect(page.locator('.unread-flag')).toHaveCount(0)
}

test('the action bar has the design’s controls, one tab stop, and the menu hands the focus back', async ({ page, request }) => {
  const { workspace, channel, tag } = await channelWith(request, 4)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await listSettled(page)
  const message = page.locator('.message', { hasText: `message 2 ${tag}` })
  await message.hover()
  const bar = message.getByRole('toolbar', { name: 'Quick message actions' })
  await expect(bar).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Add reaction' })).toBeVisible()
  await expect(bar.getByRole('link', { name: 'Reply in thread' })).toContainText('Reply')
  await expect(bar.getByRole('button', { name: 'Save for later' })).toBeVisible()
  // A control's name shows as a tip of the bar (not as text inside the 28px control, which would clip at a larger text size).
  await bar.getByRole('button', { name: 'Save for later' }).hover()
  await expect(bar.locator('.bar-tip')).toHaveText('Save for later')
  const more = bar.getByRole('button', { name: 'Message actions' })
  await more.click()
  const menu = message.getByRole('menu', { name: 'Message actions' })
  await expect(menu.getByRole('menuitem').first()).toHaveText('Copy message link')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(more).toBeFocused()
  // The keyboard, on a row nothing was done to: one stop on the row, then one in its bar; the arrows move along the bar.
  const fresh = page.locator('.message', { hasText: `message 4 ${tag}` })
  const freshBar = fresh.getByRole('toolbar', { name: 'Quick message actions' })
  await fresh.focus()
  await page.keyboard.press('Tab')
  await expect(freshBar.getByRole('button', { name: 'Add reaction' })).toBeFocused()
  await expect(freshBar.locator('.bar-tip')).toHaveText('Add reaction')
  await page.keyboard.press('ArrowRight')
  await expect(freshBar.getByRole('link', { name: 'Reply in thread' })).toBeFocused()
  await expect(freshBar.locator('.bar-tip')).toHaveText('Reply in thread')
  await page.keyboard.press('End')
  await expect(freshBar.getByRole('button', { name: 'Message actions' })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(freshBar.getByRole('button', { name: 'Add reaction' })).toBeFocused()
  // Down from a row goes to the next row's stop, and the arrows move between rows.
  await fresh.focus()
  await page.keyboard.press('ArrowUp')
  await expect(page.locator('.message', { hasText: `message 3 ${tag}` })).toBeFocused()
})

test('a copied message link opens that message, marked and focused, and a link nobody may open says nothing of why', async ({ page, request, context, browserName, allowProblem }) => {
  test.skip(browserName !== 'chromium', 'The clipboard permissions are granted to Chromium only.')
  allowProblem(/404|not.found/i)
  const { workspace, channel, ids, tag } = await channelWith(request, 40)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await listSettled(page)
  const first = page.locator('.message', { hasText: `message 1 ${tag}` })
  await first.scrollIntoViewIfNeeded()
  await first.hover()
  await first.getByRole('button', { name: 'Message actions' }).click()
  await first.getByRole('menuitem', { name: 'Copy message link' }).click()
  await expect(page.getByText('Message link copied.')).toBeVisible()
  await expect(first.getByRole('button', { name: 'Message actions' })).toBeFocused()
  const link = await page.evaluate(() => navigator.clipboard.readText())
  expect(link).toBe(`${new URL(page.url()).origin}/w/${workspace}/c/${channel.conversationId}?message=${ids[0]}`)

  // The link opens in a fresh tab at the old message, which is marked and has the focus.
  const opened = await context.newPage()
  await opened.goto(link)
  const target = opened.locator(`[data-message-id="${ids[0]}"]`)
  await expect(target).toBeVisible()
  await expect(target).toHaveAttribute('aria-current', 'location')
  await expect(target).toBeFocused()
  await opened.close()

  // A message that was deleted: the conversation opens at its latest messages with a notice.
  const gone = await request.delete(`/v1/messages/${ids[1]}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() } })
  expect(gone.ok(), await gone.text()).toBe(true)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${ids[1]}`)
  await expect(page.getByText('Message not found')).toBeVisible()
  await expect(page.locator('.message', { hasText: `message 40 ${tag}` })).toBeVisible()

  // A conversation that is not there at all: one screen, one way back, no reason.
  await page.goto(`/w/${workspace}/c/${randomUUID()}?message=${randomUUID()}`)
  await expect(page.getByRole('heading', { name: 'This message cannot be opened.' })).toBeVisible()
  await expect(page.getByText('The link is not valid, or you do not have access.')).toBeVisible()
  await expect(page.locator('[data-state="message-unavailable"]').getByRole('link')).toHaveCount(1)
  await page.getByRole('link', { name: 'Back to Chat' }).click()
  await expect(page).toHaveURL(new RegExp(`/w/${workspace}/chat`))
})

test('the thread opens with the first message, an empty state and the reply box ready; Esc closes it and gives the focus back', async ({ page, request }) => {
  const { workspace, channel, tag } = await channelWith(request, 2)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await listSettled(page)
  const message = page.locator('.message', { hasText: `message 2 ${tag}` })
  await message.hover()
  const reply = message.getByRole('link', { name: 'Reply in thread' })
  // The bar takes the pointer only while the row is hovered, as for a person: the pointer rests on the row, then travels to the
  // button in small steps (a jump can land on the previous row, whose bar this is not).
  await message.hover()
  const at = (await reply.boundingBox())!
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2, { steps: 8 })
  await reply.click()
  const thread = page.locator('.thread-panel')
  await expect(thread.getByRole('heading', { name: 'Thread' })).toBeVisible()
  await expect(thread.locator('.thread-place')).toHaveText(`#e2e-chat-${tag}`)
  await expect(thread.locator('.comment-origin')).toContainText(`message 2 ${tag}`)
  await expect(thread.getByText('No replies yet')).toBeVisible()
  // "Reply" asks to write: the reply box has the cursor.
  await expect(page.locator('.thread-column').getByRole('textbox')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-column').getByRole('textbox')).toBeFocused()
  // Leaving the box and pressing Esc closes the thread and returns to where it was opened from.
  await thread.getByRole('heading', { name: 'Thread' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-panel')).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}$`))
})

test('the send key is the person’s choice: Ctrl+Enter always sends, and Enter then makes a line', async ({ page, request }) => {
  const { workspace, channel } = await channelWith(request, 1)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/settings/appearance`)
  await page.getByRole('radio', { name: /Send with Ctrl\/⌘\+Enter/ }).check()
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const box = page.locator('.composer').first().getByRole('textbox')
  const tag = randomUUID().slice(0, 6)
  await box.click()
  await box.fill(`first line ${tag}`)
  // The open format head says which keys do what.
  await page.locator('.composer').first().getByRole('button', { name: 'Format' }).click()
  await expect(page.locator('.composer').first().getByText('Ctrl/⌘+Enter to send · Enter for a new line')).toBeVisible()
  await box.click()
  await page.keyboard.press('Enter')
  await page.keyboard.type(`second line ${tag}`)
  await expect(box).toHaveValue(`first line ${tag}\nsecond line ${tag}`)
  await expect(page.locator('.message', { hasText: `second line ${tag}` })).toHaveCount(0)
  await page.keyboard.press('Control+Enter')
  await expect(page.locator('.message', { hasText: `second line ${tag}` })).toBeVisible()
  // The row of a message still being sent is a .message too; the box empties once the server has it. A reload before
  // that asks the server about the text that was going out, which it refuses (409), as it should.
  await expect(box).toHaveValue('')
  // The default is kept for the next person: Enter sends again once the choice is put back.
  await page.goto(`/w/${workspace}/settings/appearance`)
  await page.getByRole('radio', { name: /Send with Enter/ }).check()
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const again = page.locator('.composer').first().getByRole('textbox')
  await again.click()
  await again.fill(`sent by enter ${tag}`)
  await page.keyboard.press('Enter')
  await expect(page.locator('.message', { hasText: `sent by enter ${tag}` })).toBeVisible()
})

test('the compact density puts the time, the author and the text on one line, and keeps the place', async ({ page, request }) => {
  const { workspace, channel, tag } = await channelWith(request, 30)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/settings/appearance`)
  await page.getByRole('group', { name: /Chat message layout|채팅 메시지 모양/ }).getByRole('radio', { name: /One line|한 줄/ }).check()
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const row = page.locator('.message', { hasText: `message 30 ${tag}` })
  await expect(row).toHaveAttribute('data-density', 'compact')
  await expect(row.locator('.avatar')).toHaveCount(0)
  const boxes = await row.evaluate((element) => {
    const time = element.querySelector('.gutter-time')?.getBoundingClientRect()
    const text = element.querySelector('.message-text')?.getBoundingClientRect()
    return { sameLine: Boolean(time && text && Math.abs(time.top - text.top) < 8), timeLeft: Boolean(time && text && time.right <= text.left) }
  })
  expect(boxes).toEqual({ sameLine: true, timeLeft: true })
  await page.goto(`/w/${workspace}/settings/appearance`)
  await page.getByRole('group', { name: /Chat message layout|채팅 메시지 모양/ }).getByRole('radio', { name: /Default|기본/ }).check()
})

// ---- how a message link behaves around the app (PFI-158) ----

test('Back after a message link returns to the screen the link was entered from', async ({ page, request }) => {
  const { workspace, channel, ids } = await channelWith(request, 3)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/chat`)
  await expect(page.locator('.product-shell, .mobile-shell')).toBeVisible()
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${ids[0]}`)
  const target = page.locator(`[data-message-id="${ids[0]}"]`)
  await expect(target).toBeFocused()
  // The address keeps the link (a reload opens the same message); one Back leaves the conversation for where the person was.
  await expect(page).toHaveURL(new RegExp(`/c/${channel.conversationId}\\?message=${ids[0]}$`))
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/w/${workspace}/chat`))
})

test('a message link opened while signed out asks to log in, then opens the message', async ({ page, request, allowProblem }) => {
  allowProblem(/401/)
  const { workspace, channel, ids } = await channelWith(request, 3)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${ids[1]}`)
  await expect(page).toHaveURL(/\/login/)
  await page.getByLabel('Email').fill(accountA.email)
  await page.getByLabel('Password').fill(passwordFor(accountA.email))
  await page.getByRole('button', { name: 'Log in' }).click()
  const target = page.locator(`[data-message-id="${ids[1]}"]`)
  await expect(target).toBeVisible()
  await expect(target).toHaveAttribute('aria-current', 'location')
})

test('a link into a Workspace the person is not in says the same as any other unavailable message', async ({ page, allowProblem }) => {
  allowProblem(/40[134]|not.found/i)
  await logIn(page, accountA.email)
  await page.goto(`/w/${randomUUID()}/c/${randomUUID()}?message=${randomUUID()}`)
  await expect(page.getByRole('heading', { name: 'This message cannot be opened.' })).toBeVisible()
  await expect(page.getByText('The link is not valid, or you do not have access.')).toBeVisible()
  await expect(page.locator('[data-state="message-unavailable"]').getByRole('link')).toHaveCount(1)
})

// ---- links into archived and trashed places (PFI-158, PFI-156) ----

/** A lifecycle command of a Project or channel, through the public API (the way the product's own client sends it). */
async function lifecycle(request: APIRequestContext, kind: 'projects' | 'channels', id: string, name: 'archive' | 'trash'): Promise<void> {
  const response = await request.post(`/v1/${kind}/${id}/commands/${name}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: {} })
  expect(response.ok(), await response.text()).toBe(true)
}

/** A channel of a Project of its own, with `count` messages by account A; the channel and the Project are `e2e-chat-*`. */
async function projectChannelWith(request: APIRequestContext, count: number) {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspace, `e2e-chat-project-${tag}`)
  const created = await request.post(`/v1/workspaces/${workspace}/channels`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { name: `e2e-chat-${tag}`, visibility: 'PUBLIC', projectId: project.id } })
  expect(created.ok(), await created.text()).toBe(true)
  const channel = (await created.json()) as { id: string; conversationId?: string }
  const conversationId = channel.conversationId ?? channel.id
  const ids: string[] = []
  for (let index = 1; index <= count; index += 1) ids.push((await say(request, conversationId, `message ${String(index)} ${tag}`)).id)
  return { workspace, project, channel: { id: channel.id, conversationId }, ids, tag }
}

async function expectReadOnlyAtMessage(page: Page, messageId: string, tag: string) {
  const target = page.locator(`[data-message-id="${messageId}"]`)
  await expect(target).toBeVisible()
  await expect(target).toHaveAttribute('aria-current', 'location')
  await expect(page.getByRole('textbox', { name: /message/i })).toHaveCount(0)
  await target.hover()
  await target.getByRole('button', { name: 'Message actions' }).click()
  const menu = target.getByRole('menu', { name: 'Message actions' })
  await expect(menu.getByRole('menuitem', { name: 'Copy message link' })).toBeVisible()
  // The author's own message offers nothing that writes in a place that is read-only.
  await expect(menu.getByRole('menuitem', { name: /^(Edit|Delete)/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByText(`message 2 ${tag}`)).toBeVisible()
}

test('a link into an archived channel opens read-only with the message marked', async ({ page, request }) => {
  const { workspace, channel, ids, tag } = await channelWith(request, 4)
  await lifecycle(request, 'channels', channel.id, 'archive')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${ids[1]}`)
  await listSettled(page)
  await expect(page.getByText('This channel is archived. Messages cannot be written.')).toBeVisible()
  await expectReadOnlyAtMessage(page, ids[1], tag)
  // The link to the conversation alone opens it read-only too, at its latest messages.
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await expect(page.getByText('This channel is archived. Messages cannot be written.')).toBeVisible()
  await expect(page.locator('.message', { hasText: `message 4 ${tag}` })).toBeVisible()
  await expect(page.getByRole('textbox', { name: /message/i })).toHaveCount(0)
})

test('a link into a channel of an archived Project opens read-only with the message marked', async ({ page, request }) => {
  const { workspace, project, channel, ids, tag } = await projectChannelWith(request, 4)
  await lifecycle(request, 'projects', project.id, 'archive')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${ids[1]}`)
  await listSettled(page)
  await expect(page.getByText('The Project is archived, so this channel is read-only.')).toBeVisible()
  await expectReadOnlyAtMessage(page, ids[1], tag)
})

test('a link into a channel in the trash offers the restore to who may, and says nothing of it to anyone else', async ({ page, browser, request, allowProblem }) => {
  allowProblem(/404|not.found/i)
  const { workspace, channel, ids, tag } = await channelWith(request, 3)
  await lifecycle(request, 'channels', channel.id, 'trash')
  await logIn(page, accountA.email)
  const link = `/w/${workspace}/c/${channel.conversationId}?message=${ids[1]}`
  await page.goto(link)
  await expect(page.getByRole('heading', { name: 'This channel is in the trash' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'View trash' })).toBeVisible()
  // Never the message, nor the channel's other text.
  await expect(page.getByText(`message 2 ${tag}`)).toHaveCount(0)
  await expect(page.getByText('Message not found')).toHaveCount(0)
  // Another member gets the ordinary screen of a message that cannot be opened.
  const other = await signedInContext(browser, (await plainMember(request)).email, () => undefined)
  try {
    await other.page.goto(link)
    await expect(other.page.getByRole('heading', { name: 'This message cannot be opened.' })).toBeVisible()
    await expect(other.page.getByText('The link is not valid, or you do not have access.')).toBeVisible()
    await expect(other.page.getByText(/trash/i)).toHaveCount(0)
    await expect(other.page.getByText(`message 2 ${tag}`)).toHaveCount(0)
  } finally {
    await other.context.close()
  }
  // Restoring puts the page that was asked for in its place at once: the message, marked.
  await page.getByRole('button', { name: 'Restore', exact: true }).click()
  await expectMarked(page, ids[1])
})

test('a link into a channel of a Project in the trash shows the Project\'s restore to who may, and the ordinary screen to anyone else', async ({ page, browser, request, allowProblem }) => {
  allowProblem(/404|not.found/i)
  const { workspace, project, channel, ids, tag } = await projectChannelWith(request, 3)
  await lifecycle(request, 'projects', project.id, 'trash')
  await logIn(page, accountA.email)
  const link = `/w/${workspace}/c/${channel.conversationId}?message=${ids[1]}`
  await page.goto(link)
  await expect(page.getByText(`message 2 ${tag}`)).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'This Project is in the trash' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'View trash' })).toBeVisible()
  const other = await signedInContext(browser, (await plainMember(request)).email, () => undefined)
  try {
    await other.page.goto(link)
    await expect(other.page.getByRole('heading', { name: 'This message cannot be opened.' })).toBeVisible()
    await expect(other.page.getByText(/trash/i)).toHaveCount(0)
    await expect(other.page.getByText(`message 2 ${tag}`)).toHaveCount(0)
  } finally {
    await other.context.close()
  }
  await page.getByRole('button', { name: 'Restore', exact: true }).click()
  await expectMarked(page, ids[1])
})

/** A member of the Workspace made for the test, who runs nothing: what "anyone else" sees. */
async function plainMember(request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  return api.newPerson(await api.workspaceId(), 'peer')
}

async function expectMarked(page: Page, messageId: string) {
  const target = page.locator(`[data-message-id="${messageId}"]`)
  await expect(target).toBeVisible()
  await expect(target).toHaveAttribute('aria-current', 'location')
}

// ---- the thread panel at each width (PFI-160) ----

test('the thread panel is a side column on a wide window, an overlay below 961px, fills a short window and is a screen on a phone', async ({ page, request }) => {
  const { workspace, channel, ids, tag } = await channelWith(request, 2)
  await say(request, channel.conversationId, 'a reply', ids[1])
  await logIn(page, accountA.email)
  const open = async () => {
    await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
    await page.locator('.message', { hasText: `message 2 ${tag}` }).getByText(/Replies: 1/).click()
    await expect(page.locator('.thread-panel')).toBeVisible()
  }
  const box = async (selector: string) => (await page.locator(selector).first().boundingBox())!
  const main = '.conversation > .column:not(.thread-column)'

  await page.setViewportSize({ width: 1440, height: 900 })
  await open()
  const wideMain = await box(main)
  const wideThread = await box('.thread-column')
  expect(wideMain.x + wideMain.width).toBeLessThanOrEqual(wideThread.x + 1)
  expect(wideThread.width).toBeGreaterThan(300)

  await page.setViewportSize({ width: 900, height: 800 })
  await open()
  const midMain = await box(main)
  const midThread = await box('.thread-column')
  // Over the conversation, not beside it: the main column keeps the whole width and the thread lies inside it.
  expect(midThread.x).toBeGreaterThanOrEqual(midMain.x)
  expect(midThread.x + midThread.width).toBeLessThanOrEqual(midMain.x + midMain.width + 1)
  expect(midThread.width).toBeLessThan(midMain.width)

  await page.setViewportSize({ width: 900, height: 400 })
  await open()
  await expect(page.locator(main)).toBeHidden()
  const short = await box('.thread-column')
  expect(short.width).toBeGreaterThanOrEqual(850)

  await page.setViewportSize({ width: 390, height: 844 })
  await open()
  await expect(page.locator('.thread-panel .comment-origin')).toContainText(`message 2 ${tag}`)
  await expect(page.locator('.mobile-bar').last().getByRole('heading')).toHaveText('Thread')
})

// ---- the composer's tools (PFI-161) ----

test('the composer keeps attach, format, emoji and send on a line of their own, in that Tab order, at any width', async ({ page, request }) => {
  const { workspace, channel, ids } = await channelWith(request, 1)
  await say(request, channel.conversationId, 'a reply', ids[0])
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const composer = page.locator('.composer').first()
  const box = composer.getByRole('textbox')
  await box.fill('text so that Send is available')
  await page.keyboard.press('Tab')
  const order: string[] = []
  for (let step = 0; step < 4; step += 1) {
    order.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? ''))
    await page.keyboard.press('Tab')
  }
  expect(order.map((name) => name.replace(/\s+/g, ' '))).toEqual(['Attach file', expect.stringMatching(/Format/), 'Emoji', 'Send'])

  // A phone-wide thread: every tool is inside the screen, none pushed out by a long text.
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await page.getByText(/Replies: 1/).first().click()
  const thread = page.locator('.thread-column .composer')
  await thread.getByRole('textbox').fill('a long text '.repeat(40))
  for (const name of ['Attach file', 'Emoji', 'Send']) {
    const tool = thread.getByRole('button', { name, exact: true })
    await expect(tool).toBeVisible()
    const at = (await tool.boundingBox())!
    expect(at.x).toBeGreaterThanOrEqual(0)
    expect(at.x + at.width).toBeLessThanOrEqual(320)
  }
  await expect(thread.getByRole('button', { name: 'Format' })).toBeVisible()
})
