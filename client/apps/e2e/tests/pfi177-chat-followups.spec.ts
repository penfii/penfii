import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-177: the chat follow-ups of the v0.6.1 candidate check, in a browser. A channel of its own per test (`e2e-chat-*`).

const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function say(request: APIRequestContext, conversationId: string, bodyMd: string, threadRootId: string | null = null) {
  const sent = await request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd, threadRootId, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  return (await sent.json()) as { id: string }
}

async function channelWithThread(request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await owner.createChannel(workspace, `e2e-chat-${tag}`)
  const root = await say(request, channel.conversationId, `first ${tag}`)
  await say(request, channel.conversationId, `a reply ${tag}`, root.id)
  for (let index = 2; index <= 6; index += 1) await say(request, channel.conversationId, `message ${String(index)} ${tag}`)
  return { workspace, channel, tag }
}

const mainColumn = '.conversation > .column:not(.thread-column)'

async function openThread(page: Page, workspace: string, conversationId: string, tag: string) {
  await page.goto(`/w/${workspace}/c/${conversationId}`)
  const opener = page.locator('.message', { hasText: `first ${tag}` }).getByText(/Replies: 1/)
  await opener.focus()
  await opener.click()
  await expect(page.locator('.thread-panel')).toBeVisible()
  return opener
}

// ---- 1. the thread at 641-960 px is an overlay with one active message box ----

for (const size of [{ width: 800, height: 1100 }, { width: 900, height: 800 }]) {
  test(`at ${String(size.width)}×${String(size.height)} the thread lies over the channel: one active message box, the channel inert under a scrim, Esc and the scrim close it`, async ({ page, request }) => {
    const { workspace, channel, tag } = await channelWithThread(request)
    await logIn(page, accountA.email)
    await page.setViewportSize(size)
    const opener = await openThread(page, workspace, channel.conversationId, tag)

    const box = async (selector: string) => (await page.locator(selector).first().boundingBox())!
    const frame = await box('.conversation')
    const main = await box(mainColumn)
    const thread = await box('.thread-column')
    // Inside the conversation, over the channel, narrower than it, and as tall as the conversation (not stacked under the channel).
    expect(thread.x).toBeGreaterThanOrEqual(frame.x - 1)
    expect(thread.x + thread.width).toBeLessThanOrEqual(frame.x + frame.width + 1)
    expect(thread.width).toBeLessThan(main.width)
    expect(Math.abs(thread.y - frame.y)).toBeLessThanOrEqual(1)
    expect(Math.abs(thread.height - frame.height)).toBeLessThanOrEqual(1)
    expect(main.height).toBeGreaterThan(thread.height - 2)

    // The channel behind it cannot be reached: inert, so no Tab stop and nothing for assistive technology to browse.
    await expect(page.locator(mainColumn)).toHaveAttribute('inert', '')
    await expect(page.locator('.thread-scrim')).toBeVisible()
    // One message box is active: the thread's. The channel's is under the scrim and out of the accessibility tree.
    await expect.poll(() => page.locator('.composer').getByRole('textbox').evaluateAll((boxes) => boxes.filter((box) => box.closest('[inert]') === null).length)).toBe(1)
    await expect(page.locator('.thread-column .composer').getByRole('textbox')).toBeFocused()
    expect(await page.locator(`${mainColumn} .composer`).evaluate((element) => element.closest('[inert]') !== null)).toBe(true)

    // Tab, forward and back, never reaches the channel.
    const inChannel = () => page.evaluate((selector) => Boolean(document.activeElement?.closest(selector)), mainColumn)
    for (let step = 0; step < 14; step += 1) {
      await page.keyboard.press('Tab')
      expect(await inChannel(), `Tab ${String(step + 1)}`).toBe(false)
    }
    for (let step = 0; step < 28; step += 1) {
      await page.keyboard.press('Shift+Tab')
      expect(await inChannel(), `Shift+Tab ${String(step + 1)}`).toBe(false)
    }

    // With text in the box Esc is the box's (the reply is not dropped by a stray key); an empty box lets Esc close the thread.
    const reply = page.locator('.thread-column .composer').getByRole('textbox')
    await reply.focus()
    await reply.fill('half a reply')
    await page.keyboard.press('Escape')
    await expect(page.locator('.thread-panel')).toBeVisible()
    await reply.fill('')
    await page.keyboard.press('Escape')
    await expect(page.locator('.thread-panel')).toHaveCount(0)
    await expect(page.locator(mainColumn)).not.toHaveAttribute('inert', '')
    await expect(page.locator('.thread-scrim')).toHaveCount(0)
    await expect(opener).toBeFocused()

    // A click on the scrim closes it as well, and the channel's scroll is where it was.
    const scrolled = await page.locator(`${mainColumn} .scroller`).evaluate((element) => element.scrollTop)
    await opener.click()
    await expect(page.locator('.thread-panel')).toBeVisible()
    const scrim = (await page.locator('.thread-scrim').boundingBox())!
    await page.mouse.click(scrim.x + 24, scrim.y + 200)
    await expect(page.locator('.thread-panel')).toHaveCount(0)
    await expect(opener).toBeFocused()
    expect(await page.locator(`${mainColumn} .scroller`).evaluate((element) => element.scrollTop)).toBe(scrolled)
  })
}

test('on a wide window the thread stays a column beside the channel: no scrim, the channel is not inert, Esc in a reply box keeps its old meaning', async ({ page, request }) => {
  const { workspace, channel, tag } = await channelWithThread(request)
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  await openThread(page, workspace, channel.conversationId, tag)
  const main = (await page.locator(mainColumn).first().boundingBox())!
  const thread = (await page.locator('.thread-column').first().boundingBox())!
  expect(main.x + main.width).toBeLessThanOrEqual(thread.x + 1)
  await expect(page.locator(mainColumn)).not.toHaveAttribute('inert', '')
  await expect(page.locator('.thread-scrim')).toHaveCount(0)
  const reply = page.locator('.thread-column .composer').getByRole('textbox')
  await reply.focus()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-panel')).toBeVisible()
  await expect(reply).toBeFocused()
})

// ---- 2. a folded channel list keeps the open channel ----

test('a long channel list, folded, shows the open channel under a rule and counts what is hidden; unfolded it has a filter that takes the focus', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 4)
  const made = [] as Array<{ name: string; conversationId: string }>
  for (let index = 0; index < 14; index += 1) made.push(await owner.createChannel(workspace, `e2e-long-${tag}-${String(index).padStart(2, '0')}`))
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  const last = made[made.length - 1]!
  await page.goto(`/w/${workspace}/c/${last.conversationId}`)
  const nav = page.getByRole('complementary')
  const current = nav.getByRole('link', { name: new RegExp(last.name) })
  await expect(current).toHaveAttribute('aria-current', 'page')
  await expect(nav.locator('.tree-pinned').getByRole('link', { name: new RegExp(last.name) })).toBeVisible()
  // The Channels group has its own button; the Project channels group, in shared data, has another.
  const more = nav.locator('.tree-pinned').filter({ has: page.getByRole('link', { name: new RegExp(last.name) }) }).locator('xpath=following-sibling::button[contains(@class,"tree-more")]')
  await expect(more).toBeVisible()
  await more.click()
  const filter = nav.getByRole('searchbox', { name: /^Find among \d+ channels$/ })
  await expect(filter).toBeFocused()
  await filter.fill(`${tag}-13`)
  await expect(nav.getByRole('link', { name: new RegExp(`e2e-long-${tag}-13`) })).toBeVisible()
  await expect(nav.getByRole('link', { name: new RegExp(`e2e-long-${tag}-02`) })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(filter).toHaveValue('')
})

// ---- 3. 200% text ----

test('at 200% text the rail labels are never cut and break only between words where a word fits and a document name wraps instead of being cut', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/w/${workspace}/chat`)
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  const rail = page.locator('.rail')
  await expect(rail).toBeVisible()
  // The rail is 6.9 times its label font (0.68rem) once that is more than 76px, so a label fits whole (PFI-352 item 4).
  expect(Math.abs((await rail.boundingBox())!.width - 0.68 * 32 * 6.9)).toBeLessThanOrEqual(1)
  // No label is wider than its link: nothing is cut or pushed out.
  const cut = await page.locator('.rail-link, .rail-button').evaluateAll((items) => items.filter((item) => item.scrollWidth > item.clientWidth + 1).map((item) => item.textContent))
  expect(cut).toEqual([])
  expect(await page.locator('.rail-link').first().evaluate((item) => getComputedStyle(item).wordBreak)).toBe('keep-all')
})

// ---- 5. the mark of a link ----

test('the message a link opened is marked about a second and a half after it is seen, then the mark goes and aria-current stays', async ({ page, request }) => {
  const { workspace, channel, tag } = await channelWithThread(request)
  const owner = await apiAs(request, accountA.email)
  const got = (await owner.messages(channel.conversationId)) as unknown as Array<{ id: string; bodyMd: string }> | { items: Array<{ id: string; bodyMd: string }> }
  const list = Array.isArray(got) ? got : got.items
  const target = list.find((item) => item.bodyMd === `message 3 ${tag}`)!
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?message=${target.id}`)
  const row = page.locator(`[data-message-id="${target.id}"]`)
  await expect(row).toHaveClass(/message-target/)
  await expect(row).toHaveAttribute('aria-current', 'location')
  await expect(row).not.toHaveClass(/message-target/, { timeout: 5000 })
  await expect(row).toHaveAttribute('aria-current', 'location')
})

// ---- 6. first-visit sign-in ----

test('a browser that never had a session is sent to a plain sign-in, not told the session expired', async ({ browser }) => {
  const context = await browser.newContext()
  const fresh = await context.newPage()
  await fresh.goto('/')
  await expect(fresh.getByRole('button', { name: /^Log in/ })).toBeVisible()
  await expect(fresh.getByText('Your session has expired')).toHaveCount(0)
  await context.close()
})

// ---- 7. phone quick jump ----

test('on a phone the quick jump results fill the screen down to its bottom', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/w/${workspace}`)
  await page.getByRole('button', { name: 'Quick jump' }).first().click()
  const dialog = page.getByRole('dialog', { name: /Quick jump/ })
  await expect(dialog).toBeVisible()
  const list = dialog.locator('.palette-list')
  await expect(list).toBeVisible()
  const box = (await list.boundingBox())!
  expect(box.height).toBeGreaterThan(450)
  expect(box.y + box.height).toBeGreaterThan(844 - 24)
})
