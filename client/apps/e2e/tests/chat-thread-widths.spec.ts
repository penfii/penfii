import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/*
 * PFI-280: the chat uses the whole work area, running text keeps its line length, and an open thread takes half of it
 * (never leaving the main column under 640px) until the person sets a width.
 */
const HEADERS = { 'x-penfii-client': '1' }

const boxes = async (page: Page) => {
  await page.locator('.conversation > .column:not(.thread-column) > .composer').waitFor({ state: 'attached' })
  return measure(page)
}
const measure = (page: Page) => page.evaluate(() => {
  const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
  const conversation = document.querySelector('.conversation')!
  const column = box('.conversation > .column:not(.thread-column)')!
  const composer = box('.conversation > .column:not(.thread-column) > .composer')!
  const line = Math.max(0, ...[...document.querySelectorAll('.conversation > .column:not(.thread-column) .message-text p')].map((p) => p.getBoundingClientRect().width))
  return {
    area: Math.round(conversation.getBoundingClientRect().width),
    main: Math.round(column.width),
    thread: Math.round(box('.thread-column')?.width ?? 0),
    composerGap: Math.round(column.right - composer.right),
    line: Math.round(line),
    sideScroll: conversation.scrollWidth - conversation.clientWidth,
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
    nav: Math.round(box('.context-nav')?.width ?? 0),
  }
})

async function channelWithMessages(page: Page, request: import('@playwright/test').APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-width-${randomUUID().slice(0, 6)}`)
  const send = async (bodyMd: string) => {
    const response = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd } })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { id: string }).id
  }
  for (let at = 0; at < 30; at += 1) await send(`Message ${String(at)}. ${'A sentence long enough to be wrapped by the line length. '.repeat(3)}`)
  const root = await send(`${'w'.repeat(400)}\n\n\`\`\`\n${'const value = 1; '.repeat(30)}\n\`\`\``)
  for (let at = 0; at < 3; at += 1) await send(`After the root ${String(at)}`)
  await logIn(page, accountA.email)
  const chat = `/w/${workspaceId}/c/${channel.conversationId}`
  return { chat, thread: `${chat}/t/${root}` }
}

test('the chat uses the whole column and an open thread takes half of the area', async ({ page, request }, info) => {
  const { chat, thread } = await channelWithMessages(page, request)
  const shoot = async (name: string) => info.attach(name, { body: await page.screenshot(), contentType: 'image/png' })
  for (const [width, main, threadWidth] of [[1280, 640, 540], [1440, 670, 670], [1920, 798, 798], [2560, 1118, 1118], [961, 581, 280]] as const) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(chat)
    await expect(page.getByRole('article').last()).toBeVisible()
    const closed = await boxes(page)
    // 32px of the column, plus the row's margin and padding.
    expect(closed.composerGap, `${String(width)}: composer ends where the column does`).toBeLessThanOrEqual(64)
    expect(closed.line, `${String(width)}: a line of text`).toBeLessThanOrEqual(896)
    expect(closed.pageScroll).toBeLessThanOrEqual(0)
    await shoot(`closed-${String(width)}`)
    await page.goto(thread)
    await expect(page.locator('.thread-column .composer')).toBeVisible()
    await expect.poll(async () => (await boxes(page)).thread, { message: `${String(width)}: thread` }).toBe(threadWidth)
    const open = await boxes(page)
    expect(Math.abs(open.main - main), `${String(width)}: main is ${String(open.main)}`).toBeLessThanOrEqual(1)
    expect(open.sideScroll, `${String(width)}: no sideways scroll`).toBeLessThanOrEqual(0)
    await shoot(`open-${String(width)}`)
  }
})

test('a stored width, the handle, and what stays in place while the thread opens and closes', async ({ page, request }, info) => {
  const { chat, thread } = await channelWithMessages(page, request)
  await page.setViewportSize({ width: 1920, height: 900 })
  const handle = page.getByRole('separator', { name: /스레드 너비|thread width/i })
  for (const [stored, shown] of [['500', 500], ['420', 798], ['100', 280]] as const) {
    await page.evaluate((value) => localStorage.setItem('penfii.threadWidth', value), stored)
    await page.goto(thread)
    await expect.poll(async () => (await boxes(page)).thread).toBe(shown)
    await expect(handle).toHaveAttribute('aria-valuenow', String(shown))
    expect(await page.evaluate(() => localStorage.getItem('penfii.threadWidth'))).toBe(stored)
  }
  await handle.focus()
  await handle.press('End')
  const widest = Number(await handle.getAttribute('aria-valuemax'))
  await expect.poll(async () => (await boxes(page)).thread).toBe(widest)
  await handle.press('Home')
  await expect.poll(async () => (await boxes(page)).thread).toBe(280)
  await handle.press('Shift+ArrowLeft')
  await expect.poll(async () => (await boxes(page)).thread).toBe(344)
  const grab = (await handle.boundingBox())!
  await page.mouse.move(grab.x + grab.width / 2, grab.y + 300)
  await page.mouse.down()
  await page.mouse.move(grab.x + grab.width / 2 - 200, grab.y + 300, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await boxes(page)).thread).toBe(544)
  await handle.dblclick()
  await expect.poll(async () => (await boxes(page)).thread).toBe(798)

  // A draft, and the message a person reading the middle sees first, stay while the thread opens and closes.
  await page.goto(chat)
  const composer = page.locator('.conversation > .column:not(.thread-column) > .composer').getByRole('textbox')
  await composer.fill('a draft that stays')
  const scroller = page.locator('.conversation > .column:not(.thread-column) .scroller')
  await scroller.evaluate((node) => { node.scrollTop = Math.round(node.scrollHeight / 2) })
  const first = () => scroller.evaluate((node) => {
    const top = node.getBoundingClientRect().top
    return [...node.querySelectorAll('article')].find((article) => article.getBoundingClientRect().top >= top)?.querySelector('.message-text p')?.textContent?.match(/Message \d+\./)?.[0]
  })
  const before = await first()
  const replies = page.getByRole('article').filter({ hasText: before! }).first()
  await replies.hover()
  await replies.getByRole('link', { name: /스레드에서 답글 달기|Reply in thread/ }).click()
  await expect.poll(async () => (await boxes(page)).thread).toBe(798)
  await expect(replies, 'the message seen first is still seen').toBeInViewport()
  await expect(composer).toHaveValue('a draft that stays')
  await page.locator('.thread-column .thread-close').click()
  await expect.poll(async () => (await boxes(page)).thread).toBe(0)
  await expect(replies, 'the message seen first is still seen').toBeInViewport()
  await expect(composer).toHaveValue('a draft that stays')

  // Narrow windows stay as they were: over the chat at 800px, a screen of its own on a phone; dark theme for the record.
  await page.emulateMedia({ colorScheme: 'dark' })
  for (const width of [800, 390, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 256 : 844 })
    await page.goto(thread)
    const panel = page.locator('.thread-column')
    await expect(panel).toBeVisible()
    const box = (await panel.boundingBox())!
    expect(Math.round(box.width)).toBe(width === 800 ? 420 : width)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    await expect(panel.locator('.thread-close')).toBeInViewport()
    await info.attach(`dark-${String(width)}`, { body: await page.screenshot(), contentType: 'image/png' })
  }
})
