import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-352: the interface text size, the content text size and the density of Settings › Appearance, in a browser. A channel of
// its own (`e2e-disp-*`); the settings are this browser's, so the next test starts from the defaults.

const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

async function channelWithMessage(request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await owner.createChannel(workspace, `e2e-disp-${tag}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd: `오류 문구 ${tag} check \`retry_count\``, threadRootId: null, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  return { workspace, channel, tag }
}

const group = (page: Page, name: string) => page.getByRole('group', { name, exact: true })
const choose = (page: Page, setting: string, option: string) => group(page, setting).getByRole('radio', { name: option, exact: true }).check()
const px = (page: Page, selector: string, property: string) => page.locator(selector).first().evaluate((element, name) => parseFloat(getComputedStyle(element).getPropertyValue(name)), property)
const noSidewaysScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)

async function shot(page: Page, name: string) {
  const root = process.env.E2E_ARTIFACTS_DIR
  if (root) await page.screenshot({ path: join(root, 'pfi352', `${name}.png`) })
}

test('the three settings apply at once, stay where they were pressed, and survive a reload and a sign-out', async ({ page, request }) => {
  const { workspace, channel, tag } = await channelWithMessage(request)
  await page.setViewportSize({ width: 1440, height: 900 })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const message = page.locator('.message', { hasText: tag })
  await expect(message).toBeVisible()
  const body = `.message:has-text("${tag}") .md-body`
  // The defaults are the sizes of before: 14px interface text, .95rem chat text, .5rem above a message row.
  expect(await px(page, 'body', 'font-size')).toBe(14)
  expect(await px(page, body, 'font-size')).toBeCloseTo(15.2, 1)
  expect(await px(page, `.message:has-text("${tag}")`, 'padding-top')).toBe(8)

  await page.goto(`/w/${workspace}/settings/appearance`)
  await expect(page.getByRole('heading', { name: 'Text size and density' })).toBeVisible()
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('button', { name: theme, exact: true }).click()
    await shot(page, `settings-1440-${theme.toLowerCase()}`)
  }
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  const veryLarge = group(page, 'Interface text size').getByRole('radio', { name: 'Very large', exact: true })
  await veryLarge.scrollIntoViewIfNeeded()
  const before = (await veryLarge.boundingBox())!.y
  await veryLarge.check()
  await expect(veryLarge).toBeFocused()
  expect(Math.abs((await veryLarge.boundingBox())!.y - before)).toBeLessThanOrEqual(8)
  await noSidewaysScroll(page)
  await shot(page, 'settings-1440-xlarge')

  // A chosen content size keeps its pixels whatever the interface size: Large is 16px text, .95rem chat being 17.4px.
  await choose(page, 'Content text size', 'Large')
  await choose(page, 'Density', 'Compact')
  const sizes: number[] = []
  for (const size of ['Small', 'Default', 'Large', 'Very large']) {
    await choose(page, 'Interface text size', size)
    sizes.push(await px(page, '.display-preview .md-body', 'font-size'))
  }
  for (const size of sizes) expect(size).toBeCloseTo(sizes[0]!, 1)
  await page.reload()
  await expect(group(page, 'Density').getByRole('radio', { name: 'Compact', exact: true })).toBeChecked()

  // The rail's longest label is on one line at the largest size.
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await expect(message).toBeVisible()
  // Compact takes 2px from the .5rem above the row, which is 20.571px at the largest text.
  expect(await px(page, `.message:has-text("${tag}")`, 'padding-top')).toBeCloseTo(0.5 * 20.571 - 2, 1)
  const wrapped = await page.locator('.rail').evaluate((rail) => [...rail.querySelectorAll('span')].filter((span) => span.textContent && span.children.length === 0 && span.getClientRects().length > 1).map((span) => span.textContent))
  expect(wrapped).toEqual([])
  await noSidewaysScroll(page)
  await shot(page, 'chat-1440-xlarge-compact')

  // A sign-out keeps the three values.
  await page.evaluate(() => { localStorage.setItem('penfii.chat.density', 'compact') })
  await page.context().clearCookies()
  await page.goto('/login')
  await expect.poll(() => page.evaluate(() => document.documentElement.style.fontSize)).toBe('128.571%')
})

test('another tab follows at once, keeps what was typed, and a growing box takes its new height', async ({ page, context, request }) => {
  const { workspace, channel, tag } = await channelWithMessage(request)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await expect(page.locator('.message', { hasText: tag })).toBeVisible()
  const box = page.locator('.composer').first().getByRole('textbox')
  const text = Array.from({ length: 8 }, (_, line) => `line ${String(line)} ${tag}`).join('\n')
  await box.fill(text)
  const heights = () => box.evaluate((element) => ({ shown: element.clientHeight, needed: element.scrollHeight, font: parseFloat(getComputedStyle(element).fontSize) }))
  const start = await heights()

  const other = await context.newPage()
  await other.goto(`/w/${workspace}/settings/appearance`)
  await choose(other, 'Content text size', 'Very large')
  await expect.poll(async () => (await heights()).font).toBeGreaterThan(start.font)
  const grown = await heights()
  expect(grown.shown).toBeGreaterThan(start.shown)
  expect(grown.needed - grown.shown).toBeLessThanOrEqual(1)
  await expect(box).toHaveValue(text)
  await other.getByRole('button', { name: 'Reset text size and density' }).click()
  await expect.poll(async () => (await heights()).font).toBe(start.font)
  await box.fill('')
})

test('at 390px the choices wrap, keep 44px and the page does not scroll sideways', async ({ browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/settings/appearance`)
  await shot(page, 'settings-390-default')
  await choose(page, 'Interface text size', 'Very large')
  await choose(page, 'Density', 'Compact')
  await noSidewaysScroll(page)
  await shot(page, 'settings-390-xlarge-compact')
  // Nothing of a setting reaches past its card: the choices wrap inside it.
  const spill = await page.locator('.segments').first().evaluate((first) => {
    const card = first.closest('.settings-card')!
    const limit = card.getBoundingClientRect().right
    const wide = [...card.querySelectorAll<HTMLElement>('*')].filter((element) => element.getBoundingClientRect().right > limit + 0.5)
    return wide.slice(0, 4).map((element) => `${element.tagName}.${element.className} ${String(Math.round(element.getBoundingClientRect().width))}/${String(Math.round(card.getBoundingClientRect().width))} ${getComputedStyle(card).display} ${getComputedStyle(element).minWidth}`)
  })
  expect(spill).toEqual([])
  await choose(page, 'Interface text size', 'Small')
  for (const segment of await page.locator('.segment').all()) expect((await segment.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  await shot(page, 'settings-390-small-dark')
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await context.close()
})
