import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// The files of a new direct message go to the conversation it becomes only while they are unsent.
async function setup(page: Page, request: APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const invited = await api.newPerson(workspaceId, `dmf-${tag}`)
  const otherId = (await (await apiAs(request, invited.email)).me()).id
  const me = (await (await apiAs(request, accountA.email)).me()).id
  await logIn(page, accountA.email)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await page.goto(`/w/${workspaceId}/dm/new?users=${otherId}`)
  await page.locator('.composer input[type=file]').setInputFiles({ name: `dm-${tag}.txt`, mimeType: 'text/plain', buffer: Buffer.from('attached') })
  await expect(page.locator('.composer')).toContainText(`dm-${tag}.txt`)
  // Stored, not only chosen: a test that holds transfers back must not catch this one.
  await expect(page.locator('.composer-send')).toBeEnabled()
  const send = async (text: string) => {
    await box.fill(text)
    await expect(page.locator('.composer-send')).toBeEnabled()
    await box.press('ControlOrMeta+Enter')
  }
  const card = page.locator('.composer').getByText(`dm-${tag}.txt`)
  const failed = page.locator('.message.outgoing-failed')
  const message = (text: string) => page.locator('.message:not(.outgoing-failed)').filter({ hasText: text })
  return { api, workspaceId, tag, invited, me, otherId, box, send, card, failed, message }
}

test('after the first message of a new DM with a file, the next one is sent without it', async ({ page, request }) => {
  const t = await setup(page, request)
  await t.send(`first ${t.tag}`)
  await expect(page).toHaveURL(/\/c\//)
  await expect(t.message(`first ${t.tag}`)).toHaveCount(1)
  await expect(t.card).toHaveCount(0)
  await t.box.fill(`second ${t.tag}`)
  await t.box.press('ControlOrMeta+Enter')
  await expect(t.message(`second ${t.tag}`)).toHaveCount(1)
  await expect(t.failed).toHaveCount(0)
})

test('a lost answer to the new DM itself: sent once with its file, and nothing left behind', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const t = await setup(page, request)
  let lose = true
  await page.route(`**/v1/workspaces/${t.workspaceId}/dms`, async (route) => {
    if (route.request().method() !== 'POST' || !lose) return route.fallback()
    lose = false
    await route.fetch() // the server makes the conversation
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await t.send(`lost ${t.tag}`)
  // The DM is there by now: the failed message and its file are in it, whether the app has moved there or not yet.
  await expect(t.failed).toBeVisible()
  await expect(t.card).toBeVisible()
  await t.failed.getByRole('button').click()
  await expect(page).toHaveURL(/\/c\//)
  await expect(t.message(`lost ${t.tag}`)).toContainText(`dm-${t.tag}.txt`)
  await expect(t.failed).toHaveCount(0)
  await expect(t.card).toHaveCount(0)
})

// The other person starts the conversation while mine failed: my message and its file are in that conversation.
test('a DM the other person starts takes over my failed message and its file', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const t = await setup(page, request)
  let down = true
  await page.route(`**/v1/workspaces/${t.workspaceId}/dms`, async (route) => {
    if (route.request().method() !== 'POST' || !down) return route.fallback()
    down = false
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await t.send(`mine ${t.tag}`)
  await expect(t.failed).toBeVisible()
  const theirs = await apiAs(request, t.invited.email)
  const made = await theirs.request.post(`/v1/workspaces/${t.workspaceId}/dms`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { userIds: [t.otherId, t.me] } })
  expect(made.ok()).toBeTruthy()
  // Their first words are what tells this page that the conversation exists.
  const { id: conversationId } = (await made.json()) as { id: string }
  const said = await theirs.request.post(`/v1/conversations/${conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd: `theirs ${t.tag}`, threadRootId: null, replyToId: null, fileIds: [] } })
  expect(said.ok(), await said.text()).toBeTruthy()
  await expect(page).toHaveURL(/\/c\//)
  await expect(t.card).toBeVisible()
  await t.failed.getByRole('button').click()
  await expect(t.message(`mine ${t.tag}`)).toContainText(`dm-${t.tag}.txt`)
  await expect(t.card).toHaveCount(0)
  await t.box.fill(`then ${t.tag}`)
  await t.box.press('ControlOrMeta+Enter')
  await expect(t.message(`then ${t.tag}`)).toHaveCount(1)
  await expect(t.failed).toHaveCount(0)
})

test('two tabs on one new DM: each keeps its own file, and the second sends its own into the conversation', async ({ page, request }) => {
  const t = await setup(page, request)
  const other = await page.context().newPage()
  await other.goto(`/w/${t.workspaceId}/dm/new?users=${t.otherId}`)
  await other.locator('.composer input[type=file]').setInputFiles({ name: `tab2-${t.tag}.txt`, mimeType: 'text/plain', buffer: Buffer.from('second tab') })
  await expect(other.locator('.composer')).toContainText(`tab2-${t.tag}.txt`)
  await t.send(`from one ${t.tag}`)
  await expect(t.message(`from one ${t.tag}`)).toContainText(`dm-${t.tag}.txt`)
  await expect(t.card).toHaveCount(0)
  // The second tab hears of the conversation and goes there, with its own file and not the first tab's.
  await expect(other).toHaveURL(/\/c\//)
  await expect(other.locator('.composer')).toContainText(`tab2-${t.tag}.txt`)
  await expect(other.locator('.composer')).not.toContainText(`dm-${t.tag}.txt`)
  await other.getByRole('textbox', { name: /message/i }).last().fill(`from two ${t.tag}`)
  await other.locator('.composer-send').click()
  await expect(other.locator('.message').filter({ hasText: `from two ${t.tag}` })).toContainText(`tab2-${t.tag}.txt`)
  await expect(other.locator('.message.outgoing-failed')).toHaveCount(0)
})

test('an upload cut off by leaving the new DM comes back as a card to retry', async ({ page, request, allowProblem }) => {
  allowProblem(/net::ERR/) // the transfer this test abandons
  const t = await setup(page, request)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/v1/files/*/content', async (route) => {
    if (route.request().method() === 'PUT') await held
    await route.fallback().catch(() => undefined)
  })
  await page.locator('.composer input[type=file]').setInputFiles({ name: `slow-${t.tag}.txt`, mimeType: 'text/plain', buffer: Buffer.from('slow') })
  const channel = await t.api.createChannel(t.workspaceId, `e2e-away-${t.tag}`)
  const go = (to: string) => page.evaluate((path) => {
    history.pushState({ idx: ((history.state as { idx?: number } | null)?.idx ?? 0) + 1 }, '', path)
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  }, to)
  await go(`/w/${t.workspaceId}/c/${channel.conversationId}`)
  await expect(page.locator('.composer')).not.toContainText(`slow-${t.tag}.txt`)
  release()
  await go(`/w/${t.workspaceId}/dm/new?users=${t.otherId}`)
  const composer = page.locator('.composer')
  await expect(composer).toContainText(/upload stopped/i)
  await composer.getByRole('button', { name: /retry/i }).click()
  await t.send(`with both ${t.tag}`)
  await expect(t.message(`with both ${t.tag}`)).toContainText(`slow-${t.tag}.txt`)
  await expect(t.message(`with both ${t.tag}`)).toContainText(`dm-${t.tag}.txt`)
})
