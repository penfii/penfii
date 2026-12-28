import { randomUUID } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expectReachable } from '../support/reachable'

// Every menu, popover and list of the messenger can be seen and pressed where it opens: from the lowest and the highest
// message, from the thread panel, and from the last row of the side list, at 1440x900 and 1280x600 (a click scrolls a
// cut-off box into reach, which a person cannot, so each item is hit-tested with expectReachable).

const SIZES = [{ width: 1440, height: 900 }, { width: 1280, height: 600 }] as const
const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function say(request: import('@playwright/test').APIRequestContext, conversationId: string, bodyMd: string, threadRootId: string | null = null) {
  const sent = await request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  return (await sent.json()) as { id: string }
}

/** The ⋯ menu of a message: hover it, open the toolbar's menu, hit-test the items, close it. */
async function messageMenu(page: Page, scope: Locator, which: 'first' | 'last') {
  const message = which === 'first' ? scope.locator('.message').first() : scope.locator('.message').last()
  await message.scrollIntoViewIfNeeded()
  await message.hover()
  await message.getByRole('button', { name: 'Message actions' }).click()
  const menu = message.getByRole('menu', { name: 'Message actions' })
  await expectReachable(menu.getByRole('menuitem'))
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
}

/** The quick reactions that open from the toolbar: in the thread panel the toolbar ends at the window's edge. */
async function reactionStrip(page: Page, scope: Locator, which: 'first' | 'last') {
  const message = which === 'first' ? scope.locator('.message').first() : scope.locator('.message').last()
  await message.scrollIntoViewIfNeeded()
  await message.hover()
  const toggle = message.getByRole('button', { name: 'Add reaction' })
  await toggle.click()
  await expectReachable(message.locator('.reaction-popover button'))
  // The helper hit-tests each button's middle, which a strip cut by a few pixels passes: its box is checked too.
  const strip = (await message.locator('.reaction-popover').boundingBox())!
  expect(strip.x + strip.width, 'the strip ends inside the window').toBeLessThanOrEqual(page.viewportSize()!.width)
  await toggle.click()
  await expect(message.locator('.reaction-popover')).toHaveCount(0)
}

/**
 * A list that scrolls inside its own box (the composer's @, : and / lists): the box lies inside the window, its first item
 * can be pressed, and the arrow keys bring the last one into reach (ArrowUp wraps to it) the way a person would reach it.
 */
async function expectListReachable(page: Page, list: Locator) {
  await expect(list).toBeVisible()
  const inside = await list.evaluate((box) => {
    const rect = box.getBoundingClientRect()
    return rect.top >= 0 && rect.left >= 0 && rect.bottom <= window.innerHeight && rect.right <= window.innerWidth
  })
  expect(inside, 'the list lies inside the window').toBe(true)
  await expectReachable(list.getByRole('option').first())
  await page.keyboard.press('ArrowUp')
  await expectReachable(list.locator('[role="option"][aria-selected="true"]'))
}

/** The profile card that opens from an author's name. */
async function authorCard(page: Page, scope: Locator) {
  const name = scope.locator('.message-meta .author-link').first()
  await name.scrollIntoViewIfNeeded()
  await name.click()
  const card = page.locator('.person-card')
  // The card's own action is in reach without scrolling anything.
  await expectReachable(card.locator('.dialog-actions').locator('button, a'))
  // A person in many Teams: the Team list scrolls INSIDE the card (so the action stays in reach). Every link is reachable
  // once the list has been scrolled to it, which is how a person reaches it; the ones in view are reachable at once.
  const teams = card.locator('.person-teams a')
  const count = await teams.count()
  for (let index = 0; index < count; index += 1) {
    const link = teams.nth(index)
    await link.evaluate((element) => {
      const list = element.closest<HTMLElement>('.person-teams')!
      const box = element.getBoundingClientRect()
      const frame = list.getBoundingClientRect()
      if (box.top < frame.top) list.scrollTop -= frame.top - box.top
      else if (box.bottom > frame.bottom) list.scrollTop += box.bottom - frame.bottom
    })
    await expectReachable(link)
  }
  await page.keyboard.press('Escape')
}

/** 서식 opens the toolbar; where it is too narrow for every tool the rest are behind More. */
async function formatMore(page: Page, composer: Locator) {
  await composer.getByRole('button', { name: 'Format' }).click()
  // The toolbar measures itself only once it is shown, and More comes with the measurement: asked before that, a narrow
  // toolbar looks like one that holds every tool. This observer is told of the size after the toolbar's own one.
  await composer.locator('.md-toolbar').evaluate((toolbar) => new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect()
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
    observer.observe(toolbar)
  }))
  const more = composer.locator('.md-more > button')
  if (await more.count()) {
    await more.click()
    await expectReachable(composer.locator('.md-more-list [role="menuitem"]'))
    await page.keyboard.press('Escape')
  }
  await composer.getByRole('button', { name: 'Format' }).click()
}

/** The composer's lists: @ people, : emoji, / commands, the emoji picker and More (when the row is narrow). */
async function composerPopups(page: Page, composer: Locator) {
  const area = composer.locator('textarea.md-textarea')
  for (const typed of ['@', ':sm', '/']) {
    await area.click()
    await area.fill('')
    await area.pressSequentially(typed)
    await expectListReachable(page, page.getByRole('listbox'))
    await page.keyboard.press('Escape')
    await area.fill('')
  }
  const emoji = composer.getByRole('button', { name: 'Emoji', exact: true })
  if (await emoji.count()) {
    await emoji.click()
    await expectReachable(composer.locator('.emoji-picker button'))
    await page.keyboard.press('Escape')
    await expect(composer.locator('.emoji-picker')).toHaveCount(0)
  }
}

for (const size of SIZES) {
  test(`messenger popups are reachable at ${String(size.width)}x${String(size.height)}`, async ({ page, request }) => {
    test.slow()
    await page.setViewportSize(size)
    const owner = await apiAs(request, accountA.email)
    const workspace = await owner.workspaceId()
    const tag = randomUUID().slice(0, 6)
    const channel = await owner.createChannel(workspace, `e2e-pop-${tag}`)
    // Enough channels for the side list to reach its end below the first screen.
    for (let index = 0; index < 8; index += 1) await owner.createChannel(workspace, `e2e-pop-${tag}-more-${String(index)}`)
    const root = await say(request, channel.conversationId, `first message ${tag}`)
    for (let index = 1; index <= 30; index += 1) await say(request, channel.conversationId, `message ${String(index)} ${tag}`)
    const last = await say(request, channel.conversationId, `last message ${tag}`)
    for (const id of [root.id, last.id]) {
      await say(request, channel.conversationId, `a reply to ${id.slice(0, 4)}`, id)
      await say(request, channel.conversationId, `another reply to ${id.slice(0, 4)}`, id)
    }
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
    const column = page.locator('.conversation > .column:not(.thread-column)')
    await expect(column.locator('.message').last()).toBeVisible()

    // The lowest and the highest message, and the composer under them.
    await messageMenu(page, column, 'last')
    await reactionStrip(page, column, 'last')
    await messageMenu(page, column, 'first')
    await reactionStrip(page, column, 'first')
    await authorCard(page, column)
    await composerPopups(page, column.locator('.composer'))
    await formatMore(page, column.locator('.composer'))

    // The thread panel: its own messages' menus and its own composer.
    const rootRow = column.locator('.message', { hasText: `first message ${tag}` })
    await rootRow.scrollIntoViewIfNeeded()
    await rootRow.hover()
    await rootRow.getByRole('link', { name: 'Reply in thread' }).click()
    const thread = page.locator('.thread-panel')
    await expect(thread.locator('.message').last()).toBeVisible()
    await messageMenu(page, thread, 'last')
    await reactionStrip(page, thread, 'last')
    await messageMenu(page, thread, 'first')
    await reactionStrip(page, thread, 'first')
    await authorCard(page, thread)
    await composerPopups(page, page.locator('.thread-column .composer'))
    await formatMore(page, page.locator('.thread-column .composer'))
    await page.locator('.thread-close').click()

    // The side list's last row: its menu opens against the window, not inside the clipped list.
    const rows = page.locator('.workspace-nav li.conv-slot')
    const lastRow = rows.last()
    await lastRow.scrollIntoViewIfNeeded()
    await lastRow.hover()
    await lastRow.getByRole('button', { name: 'Conversation menu' }).click()
    await expectReachable(page.getByRole('menu').getByRole('menuitem'))
    await page.keyboard.press('Escape')

    // The list's own menus: the "+" of the Channels and of the Direct messages header, and each section's ⋯, the last one scrolled to the window's foot.
    for (const name of ['Add a channel or section', 'Add a direct message']) {
      await page.getByRole('button', { name }).click()
      await expectReachable(page.getByRole('menu').getByRole('menuitem'))
      await page.keyboard.press('Escape')
    }
    const sections = page.getByRole('button', { name: 'Section menu' })
    for (let index = 0; index < await sections.count(); index += 1) {
      const toggle = sections.nth(index)
      await toggle.scrollIntoViewIfNeeded()
      await toggle.click()
      await expectReachable(page.getByRole('menu').getByRole('menuitem'))
      await page.keyboard.press('Escape')
    }
  })
}

/** A plain grey picture, wider than a phone's screen. */
function widePng(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // one byte a pixel, greyscale
  const rows = Buffer.alloc((width + 1) * height, 0x80)
  for (let row = 0; row < height; row += 1) rows[row * (width + 1)] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

test('a wide picture keeps Download and Close on a phone\'s screen', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-viewer-${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await page.locator('input[type="file"]').setInputFiles({ name: 'wide.png', mimeType: 'image/png', buffer: widePng(1200, 500) })
  await page.getByRole('button', { name: 'Send' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: /wide\.png/ }).first().click()
  const viewer = page.getByRole('dialog', { name: 'Media viewer' })
  await expectReachable(viewer.getByRole('button', { name: 'Close' }))
  await expectReachable(viewer.getByRole('link', { name: /Download/ }))
  const picture = (await viewer.locator('img').boundingBox())!
  expect(picture.x).toBeGreaterThanOrEqual(0)
  expect(picture.x + picture.width).toBeLessThanOrEqual(390)
})
