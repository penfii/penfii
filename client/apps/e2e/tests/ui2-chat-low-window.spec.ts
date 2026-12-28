import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-2-S-3: in a very low window (400% zoom) the messages keep a readable part of the screen: the bars scroll away
// above the conversation and an empty message box is one row. A phone with its keyboard open is not that low.
test('a very low window leaves room to read, and the bars and the message box stay reachable', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await api.createChannel(workspaceId, `e2e-low-${tag}`, 'PRIVATE')
  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  for (let i = 0; i < 12; i++) {
    await box.fill(`line ${i} ${tag}`)
    await box.press('ControlOrMeta+Enter')
    await expect(box).toHaveValue('')
  }
  const list = page.locator('.conversation .scroller').first()
  const bar = page.locator('.mobile-bar')
  const height = async (target: typeof list) => (await target.boundingBox())!.height

  await page.setViewportSize({ width: 360, height: 225 })
  await box.blur()
  await expect.poll(() => height(list)).toBeGreaterThanOrEqual(112)
  await expect(bar).not.toBeInViewport()
  await expect(box).toBeInViewport({ ratio: 1 })
  await expect(page.locator('.composer-send')).toBeInViewport({ ratio: 1 })
  // The one row has room to read what would be typed.
  expect((await box.boundingBox())!.width).toBeGreaterThan(160)
  await expect.poll(async () => (await box.boundingBox())!.height).toBeLessThan(45)

  // Typing: the box grows its tools and stays on screen.
  await box.fill(`typed ${tag}`)
  await expect(box).toBeInViewport({ ratio: 1 })
  await expect(page.locator('.composer-send')).toBeInViewport({ ratio: 1 })

  // The bars are still there, above.
  await bar.getByRole('button').first().focus()
  await expect(bar).toBeInViewport({ ratio: 1 })

  // A phone held sideways with its keyboard open: what is being typed, and Send, are on screen.
  await page.setViewportSize({ width: 844, height: 180 })
  await box.fill(`first line ${tag}\nsecond line\nthird line\nfourth line`)
  await box.focus()
  await box.press('ControlOrMeta+End')
  await expect(box).toBeInViewport({ ratio: 1 })
  await expect(page.locator('.composer-send')).toBeInViewport({ ratio: 1 })
  await box.fill('')

  // With a phone's keyboard open nothing changes: the bars stay and so does the box.
  await page.setViewportSize({ width: 390, height: 420 })
  await box.focus()
  await expect(bar).toBeInViewport({ ratio: 1 })
  await expect(box).toBeInViewport({ ratio: 1 })
})
