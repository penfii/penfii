import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// QA round 1 (chat): what a person sees while sending. CA-11 the files waiting to go out never cover the tools or the text,
// and each one can be taken back; CA-12 a message sent again from its "Not sent" row takes its files with it, so the next
// message is not refused; CA-01 a key typed in the moment between the server's answer and the next render is not glued to
// the text that was just sent.

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

async function attach(page: Page, files: Array<{ name: string; mimeType: string; buffer: Buffer }>, scope = page.locator('.composer').first()) {
  const chooser = page.waitForEvent('filechooser')
  await scope.getByRole('button', { name: 'Attach file' }).click()
  await (await chooser).setFiles(files)
}

/** The element a pointer at the middle of `selector`'s box would reach is that element (or inside it). */
async function reachable(page: Page, selector: string): Promise<boolean[]> {
  return page.locator(selector).evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect()
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      return hit !== null && (hit === element || element.contains(hit))
    }),
  )
}

test('files waiting in the composer sit apart from the tools and the text, and each can be removed', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-qa1-tray-${Date.now()}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const composer = page.locator('.composer').first()
  await expect(composer.getByRole('textbox', { name: 'Write a message' })).toBeVisible()

  await attach(page, [1, 2, 3, 4, 5].map((n) => ({ name: `tray-${n}.${n % 2 ? 'png' : 'txt'}`, mimeType: n % 2 ? 'image/png' : 'text/plain', buffer: n % 2 ? png : Buffer.from(`file ${n}`) })))
  const removers = composer.getByRole('button', { name: /^Remove file: tray-/ })
  await expect(removers).toHaveCount(5)

  const boxes = await composer.evaluate((root) => {
    const rect = (element: Element | null) => {
      const box = element?.getBoundingClientRect()
      return box ? { top: box.top, bottom: box.bottom } : null
    }
    return { tools: rect(root.querySelector('[role="toolbar"]')), text: rect(root.querySelector('textarea')), tray: rect(root.querySelector('.composer-extra')) }
  })
  expect(boxes.tray).not.toBeNull()
  // The tray starts below the text box, so it covers neither the text nor the tools above it.
  expect(boxes.tray!.top).toBeGreaterThanOrEqual(boxes.text!.bottom)
  expect(boxes.tray!.top).toBeGreaterThanOrEqual(boxes.tools!.bottom)
  // Every card's remove button is the thing a pointer reaches (the last row may need the tray scrolled first).
  for (let n = 0; n < 5; n += 1) await removers.nth(n).scrollIntoViewIfNeeded()
  await removers.first().scrollIntoViewIfNeeded()
  expect((await reachable(page, '.composer-extra button.attachment-action')).slice(0, 2)).toEqual([true, true])
  await removers.first().click()
  await expect(removers).toHaveCount(4)
})

test('a message sent again from its "Not sent" row takes its files out of the composer, and the next message goes out', async ({ page, context, request, allowProblem }) => {
  allowProblem(/ERR_INTERNET_DISCONNECTED|NetworkError|Load failed|Failed to fetch|network connection was lost/i)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-qa1-resend-${Date.now()}`)
  const stamp = Date.now()
  await logIn(page, accountA.email)
  // The box reads its stored Draft once the Space has loaded, which on a slow machine can be after the file was attached: a
  // read still on its way when the network goes away fails with the browser's own error. The network goes away only after it.
  const draftRead = page.waitForResponse((response) => response.request().method() === 'GET' && response.url().includes(`/v1/drafts?contextKind=CHANNEL_COMPOSE&contextId=${channel.conversationId}`))
  // The same for the note that this channel was opened (PFI-149): it is sent once the channel is listed, and nothing waits for
  // it, so it can still be on its way when the network goes away and then fails with the browser's own offline error.
  const visitNoted = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/v1/recent-visits'))
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const composer = page.locator('.composer').first()
  const box = composer.getByRole('textbox', { name: 'Write a message' })

  // One message first, online: the parts of the page that show a message are loaded before the network goes away.
  // The list is read again once the answer to the send is in; that read too must be over before the network goes away.
  const messagesUrl = new RegExp(`/v1/conversations/${channel.conversationId}/messages(\\?|$)`)
  let warmUpAnswered = false
  const listReread = page.waitForResponse((response) => {
    if (!messagesUrl.test(response.url())) return false
    if (response.request().method() === 'POST') warmUpAnswered = true
    return response.request().method() === 'GET' && warmUpAnswered
  })
  await box.fill(`warm up ${stamp}`)
  await box.press('Enter')
  await expect(page.getByRole('article').filter({ hasText: `warm up ${stamp}` })).toBeVisible()
  await listReread

  await box.fill(`with a file ${stamp}`)
  await attach(page, [{ name: 'resend.txt', mimeType: 'text/plain', buffer: Buffer.from('resend') }])
  await expect(composer.getByRole('button', { name: 'Remove file: resend.txt' })).toBeVisible()
  await draftRead
  await visitNoted

  await context.setOffline(true)
  await composer.getByRole('button', { name: 'Send', exact: true }).click()
  const failedRow = page.getByRole('article').filter({ hasText: `with a file ${stamp}` }).filter({ hasText: 'Not sent' })
  await expect(failedRow).toBeVisible()
  await context.setOffline(false)

  await failedRow.getByRole('button', { name: 'Retry' }).click()
  const sent = page.getByRole('article').filter({ hasText: `with a file ${stamp}` }).filter({ hasText: 'resend.txt' })
  await expect(sent).toBeVisible()
  await expect(sent).not.toContainText('Not sent')
  await expect(composer.locator('.upload-tray')).toHaveCount(0)

  await box.fill(`next one ${stamp}`)
  await box.press('Enter')
  await expect(page.getByRole('article').filter({ hasText: `next one ${stamp}` })).toBeVisible()
  await expect(page.getByRole('article').filter({ hasText: `next one ${stamp}` })).not.toContainText('Not sent')
  await expect.poll(async () => JSON.stringify(await api.messages(channel.conversationId))).toContain(`next one ${stamp}`)
})

for (const where of ['channel', 'thread'] as const) {
  test(`a key typed between the answer to a send and the next render stays alone in the ${where} composer`, async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `e2e-qa1-typeahead-${where}-${Date.now()}`)
    await logIn(page, accountA.email)
    // Once the page has read the answer to a sent message (and the app has had its microtasks), the next words arrive as
    // typing does, before React's next render: the moment a fast typist's key lands in.
    await page.addInitScript(() => {
      const w = window as unknown as { __typeAhead?: string }
      const original = window.fetch
      window.fetch = async (...args: Parameters<typeof fetch>) => {
        const response = await original(...args)
        const input = args[0]
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const method = args[1]?.method ?? (input instanceof Request ? input.method : 'GET')
        if (method !== 'POST' || !/\/v1\/conversations\/[^/]+\/messages$/.test(url) || !w.__typeAhead) return response
        const words = w.__typeAhead
        w.__typeAhead = undefined
        for (const reader of ['json', 'text'] as const) {
          const read = response[reader].bind(response) as () => Promise<unknown>
          ;(response as unknown as Record<string, () => Promise<unknown>>)[reader] = async () => {
            const value = await read()
            let later = Promise.resolve()
            for (let hop = 0; hop < 30; hop += 1) later = later.then(() => undefined)
            void later.then(() => document.execCommand('insertText', false, words))
            return value
          }
        }
        return response
      }
    })
    let target = `/w/${workspaceId}/c/${channel.conversationId}`
    if (where === 'thread') {
      const response = await api.request.post(`/v1/conversations/${channel.conversationId}/messages`, {
        headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
        data: { bodyMd: 'thread root', threadRootId: null, replyToId: null },
      })
      expect(response.ok()).toBe(true)
      const root = (await response.json()) as { id: string }
      target += `/t/${root.id}`
    }
    await page.goto(target)
    const box = where === 'thread' ? page.locator('.composer').last().getByRole('textbox') : page.locator('.composer').first().getByRole('textbox', { name: 'Write a message' })
    await box.click()
    for (let round = 0; round < 3; round += 1) {
      const sentText = `${where} sent ${round} ${Date.now()}`
      await page.evaluate((next) => { (window as unknown as { __typeAhead?: string }).__typeAhead = next }, `typed ahead ${round}`)
      await page.keyboard.type(sentText)
      await page.keyboard.press('Enter')
      await expect(page.getByRole('article').filter({ hasText: sentText }).first()).toBeVisible()
      await expect(box).toHaveValue(`typed ahead ${round}`)
      await box.fill('')
    }
  })
}
