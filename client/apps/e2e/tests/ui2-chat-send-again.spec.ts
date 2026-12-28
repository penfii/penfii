import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { heldSockets } from '../support/sockets'

// UI-2-S-1: "Send again" on a failed message sends what that row shows (its text and its files) and nothing that was
// typed or attached since; the composer keeps those.

const messages = (page: Page) => page.locator('.message:not(.outgoing-failed):not(.outgoing-sending)')

/** The requests these tests cut off (`route.abort`), as WebKit and Firefox word that; Chromium says ERR_FAILED. */
const CUT = /\/v1\/conversations\/[^/ ]+\/messages\S* \((Blocked by Web Inspector|NS_ERROR_FAILURE)\)/

/** `lost`: the server stores the message and its answer never arrives; otherwise it never gets the message. */
async function failedWithAFile(page: Page, request: APIRequestContext, lost = false) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await api.createChannel(workspaceId, `e2e-again-${tag}`, 'PRIVATE')
  let down = true
  // With `lost`, the live events wait from the send on: nothing tells the page that the message had arrived.
  // Every socket of the page, when the answer is to be lost: what they would say after that is held until `showUp`.
  const sockets = lost ? await heldSockets(page, /./) : null
  const showUp = () => sockets?.release()
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (!down || route.request().method() !== 'POST') return route.fallback()
    down = false
    if (lost) {
      sockets!.hold()
      await route.fetch()
      return route.abort()
    }
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const files = page.locator('.composer input[type=file]').first()
  const attach = async (name: string) => {
    await files.setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })
    await expect(page.locator('.composer-send')).toBeEnabled()
  }
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill(`meet at three ${tag}`)
  await attach(`first-${tag}.txt`)
  await box.press('ControlOrMeta+Enter')
  const failed = page.locator('.message.outgoing-failed')
  await expect(failed).toBeVisible()
  return { tag, box, attach, failed, showUp, tray: page.locator('.composer') }
}

for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`${name}: Send again sends the failed message and leaves what was written and attached since`, async ({ page, request, allowProblem }) => {
    allowProblem(/502/)
    await page.setViewportSize(viewport)
    const t = await failedWithAFile(page, request)
    await t.box.fill(`still writing ${t.tag}`)
    await t.attach(`later-${t.tag}.txt`)
    await t.failed.getByRole('button').click()
    const sent = messages(page).filter({ hasText: `meet at three ${t.tag}` })
    await expect(sent).toContainText(`first-${t.tag}.txt`)
    await expect(sent).not.toContainText(`later-${t.tag}.txt`)
    await expect(t.failed).toHaveCount(0)
    await expect(messages(page).filter({ hasText: `still writing ${t.tag}` })).toHaveCount(0)
    await expect(t.box).toHaveValue(`still writing ${t.tag}`)
    await expect(t.tray).not.toContainText(`first-${t.tag}.txt`)
    await expect(t.tray).toContainText(`later-${t.tag}.txt`)
    // The box's Draft was not ended with the other message: it is there after a reload.
    await page.reload()
    await expect(t.box).toHaveValue(`still writing ${t.tag}`)
  })
}

test('Send of other text takes the failed message\'s place: no row and no file card are left', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const t = await failedWithAFile(page, request)
  await t.box.fill(`meet at four ${t.tag}`)
  await t.box.press('ControlOrMeta+Enter')
  await expect(messages(page).filter({ hasText: `meet at four ${t.tag}` })).toContainText(`first-${t.tag}.txt`)
  await expect(t.failed).toHaveCount(0)
  await expect(messages(page).filter({ hasText: `meet at three ${t.tag}` })).toHaveCount(0)
  await expect(t.tray).not.toContainText(`first-${t.tag}.txt`)
  await expect(t.box).toHaveValue('')
})

test('Send again on a new direct message takes what was typed since to the conversation', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const invited = await api.newPerson(workspaceId, `again-${tag}`)
  const otherId = (await (await apiAs(request, invited.email)).me()).id
  let down = true
  await page.route(`**/v1/workspaces/${workspaceId}/dms`, async (route) => {
    if (!down || route.request().method() !== 'POST') return route.fallback()
    down = false
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/dm/new?users=${otherId}`)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill(`hello ${tag}`)
  await box.press('ControlOrMeta+Enter')
  const failed = page.locator('.message.outgoing-failed')
  await expect(failed).toBeVisible()
  await box.fill(`and another thing ${tag}`)
  await failed.getByRole('button').click()
  await expect(page).toHaveURL(/\/c\//)
  await expect(messages(page).filter({ hasText: `hello ${tag}` })).toHaveCount(1)
  await expect(box).toHaveValue(`and another thing ${tag}`)
  await expect(messages(page).filter({ hasText: `and another thing ${tag}` })).toHaveCount(0)
})

// UI-2-S-2: a file taken out of the tray after the send failed is no longer part of that message.
test('Send again after the failed message\'s file was removed sends the message without it', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const t = await failedWithAFile(page, request)
  await t.tray.getByRole('button', { name: new RegExp(`first-${t.tag}\\.txt`) }).click()
  await expect(t.tray).not.toContainText(`first-${t.tag}.txt`)
  await t.failed.getByRole('button').click()
  const sent = messages(page).filter({ hasText: `meet at three ${t.tag}` })
  await expect(sent).toHaveCount(1)
  await expect(sent).not.toContainText(`first-${t.tag}.txt`)
  await expect(t.failed).toHaveCount(0)
})

/** Takes the card of the failed message's file out of the tray; the server answers that a message has it. */
const removeCard = (t: Awaited<ReturnType<typeof failedWithAFile>>) => t.tray.getByRole('button', { name: new RegExp(`first-${t.tag}\\.txt`) }).click()

test('removing the file of a message whose answer was lost shows that it arrived', async ({ page, request, allowProblem }) => {
  allowProblem(/409|ERR_FAILED/)
  allowProblem(CUT)
  const t = await failedWithAFile(page, request, true)
  await removeCard(t)
  await expect(t.failed).toHaveCount(0)
  await expect(t.box).toHaveValue('')
  await page.reload()
  const sent = messages(page).filter({ hasText: `meet at three ${t.tag}` })
  await expect(sent).toHaveCount(1)
  await expect(sent).toContainText(`first-${t.tag}.txt`)
})

test('when the conversation cannot be read then, Send of the same text does not post it twice', async ({ page, request, allowProblem }) => {
  allowProblem(/409|ERR_FAILED/)
  allowProblem(CUT)
  const t = await failedWithAFile(page, request, true)
  const reads = /\/v1\/conversations\/[^/]+\/messages\?/
  await page.route(reads, (route) => route.abort())
  await removeCard(t)
  await expect(t.tray).not.toContainText(`first-${t.tag}.txt`)
  await expect(t.failed).toBeVisible()
  await t.box.press('ControlOrMeta+Enter')
  await expect(t.failed).toHaveCount(0)
  // Sent, not only on its way: a reload would bring a running send back as a failed one.
  await expect(page.locator('.message.outgoing-sending')).toHaveCount(0)
  await page.unroute(reads)
  await page.reload()
  await expect(messages(page).filter({ hasText: `meet at three ${t.tag}` })).toHaveCount(1)
})

test('a message that arrived with the file but other text takes only the file: what failed later stays', async ({ page, request, allowProblem }) => {
  allowProblem(/502|ERR_FAILED/)
  allowProblem(CUT)
  const t = await failedWithAFile(page, request, true)
  await page.route(/\/v1\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await t.box.fill(`changed my mind ${t.tag}`)
  await t.box.press('ControlOrMeta+Enter')
  await expect(t.failed).toContainText(`changed my mind ${t.tag}`)
  // The connection is back: the first message, stored with the file, shows up.
  t.showUp()
  await expect(messages(page).filter({ hasText: `meet at three ${t.tag}` })).toContainText(`first-${t.tag}.txt`)
  await expect(t.tray).not.toContainText(`first-${t.tag}.txt`)
  await expect(t.failed).toContainText(`changed my mind ${t.tag}`)
  await expect(t.box).toHaveValue(`changed my mind ${t.tag}`)
})
