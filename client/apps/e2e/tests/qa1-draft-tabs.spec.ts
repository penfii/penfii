import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, type Api } from '../support/api'

// QA1-E2E-004: one person with the same conversation open twice must not lose a draft without knowing. Another tab of the
// browser takes a newer Draft at once when its box is empty; a second device (here a second browser context, which shares
// no tab channel) finds it when it gets the focus, and then the text it shows is never thrown away silently.

const box = (page: Page) => page.locator('.composer').first().getByRole('textbox', { name: 'Write a message' })

async function savedDraft(api: Api, conversationId: string): Promise<string> {
  const stored = await api.draft('CHANNEL_COMPOSE', conversationId)
  return (stored?.payload as { body?: string } | undefined)?.body ?? ''
}

/** What a person returning to the tab does: the page is told it has the focus again. */
async function comeBack(page: Page) {
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
}

test('a second tab shows the draft typed in the first one, and its typing is kept when the first goes on', async ({ page, context, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-qa1-draft-tabs-${Date.now()}`)
  await logIn(page, accountA.email)
  const url = `/w/${workspaceId}/c/${channel.conversationId}`
  await page.goto(url)
  const second = await context.newPage()
  await second.goto(url)
  await expect(box(second)).toHaveValue('')

  await box(page).click()
  await page.keyboard.type('first tab version')
  await expect.poll(() => savedDraft(api, channel.conversationId)).toBe('first tab version')
  // The second tab was open and empty: it shows the saved draft without a reload.
  await expect(box(second)).toHaveValue('first tab version')

  // The second tab's saves are held, so what is typed there stays unsaved while the first tab saves again.
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => { release = resolve })
  await second.route('**/v1/drafts**', async (route) => {
    if (route.request().method() === 'GET') return route.continue()
    await held
    return route.abort()
  })
  await box(second).click()
  await second.keyboard.press('End')
  await second.keyboard.type(' and the second tab')
  await box(page).click()
  await page.keyboard.press('End')
  await page.keyboard.type(', longer')
  await expect.poll(() => savedDraft(api, channel.conversationId)).toBe('first tab version, longer')

  // The second tab keeps its own typing and says so, with the other draft one click away.
  await expect(second.getByRole('status').filter({ hasText: 'changed in another tab' })).toBeVisible()
  await expect(box(second)).toHaveValue('first tab version and the second tab')
  await second.getByRole('button', { name: 'Use that draft' }).click()
  await expect(box(second)).toHaveValue('first tab version, longer')
  // The held save is let go only after the route is gone: it fails, as a save that was lost would, and changes nothing.
  await second.unrouteAll({ behavior: 'ignoreErrors' })
  release()
  await expect(box(second)).toHaveValue('first tab version, longer')
})

test('a draft replaced from another device is shown with the text it replaced one click away', async ({ page, browser, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-qa1-draft-device-${Date.now()}`)
  const url = `/w/${workspaceId}/c/${channel.conversationId}`
  await logIn(page, accountA.email)
  await page.goto(url)
  const device = await browser.newContext()
  const other = await device.newPage()
  await logIn(other, accountA.email)
  await other.goto(url)
  await expect(box(other)).toHaveValue('')

  await box(page).click()
  await page.keyboard.type('written on the laptop')
  await expect.poll(() => savedDraft(api, channel.conversationId)).toBe('written on the laptop')
  // The other device loaded before that and never looked again: what it types now is a newer draft.
  await box(other).click()
  await other.keyboard.type('written on the other device')
  await expect.poll(() => savedDraft(api, channel.conversationId)).toBe('written on the other device')

  // Back on the laptop: the newer draft is shown, and the laptop's own text can be put back.
  await comeBack(page)
  await expect(box(page)).toHaveValue('written on the other device')
  await expect(page.getByRole('status').filter({ hasText: 'replaced by the one saved in another tab' })).toBeVisible()
  await page.getByRole('button', { name: 'Put my text back' }).click()
  await expect(box(page)).toHaveValue('written on the laptop')
  await expect.poll(() => savedDraft(api, channel.conversationId)).toBe('written on the laptop')

  // And the other device, coming back, is told the same way: neither text was lost.
  await comeBack(other)
  await expect(box(other)).toHaveValue('written on the laptop')
  await expect(other.getByRole('button', { name: 'Put my text back' })).toBeVisible()
  await device.close()
})
