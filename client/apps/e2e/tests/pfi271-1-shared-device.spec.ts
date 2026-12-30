import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { request as playwright } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call, deviceOf } from '../support/api'

/*
 * PFI-271 scenario 1 (PFI-254 + 255 + 272): on a shared computer A leaves a message edit in a closed tab and signs out
 * with no connection; B, who shares no Workspace with A, signs in on the same browser.
 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
const PRIVATE = 'a private thought of the first person'
const ORIGIN = () => process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'

test('the next person of a shared browser gets nothing of the one who signed out offline', async ({ page, request, watchPage, allowProblem, browserName }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const anna = await owner.newPerson(workspaceId, 'anna')
  const ben = await owner.newPerson(workspaceId, 'ben')
  const asBen = await deviceOf(ben.email)
  const benId = ((await (await asBen.get('/v1/me')).json()) as { id: string }).id
  // B leaves the only Workspace: the account remains and shares none with A.
  await call(request, 'DELETE', `/v1/workspaces/${workspaceId}/members/${benId}`)

  const asAnna = await deviceOf(anna.email)
  expect((await asAnna.put('/v1/me/avatar', { headers: { 'x-penfii-client': '1', 'content-type': 'image/png' }, data: PNG })).status()).toBe(204)
  const channel = await owner.createChannel(workspaceId, `e2e-shared-${randomUUID().slice(0, 6)}`)
  await owner.addChannelMember(channel.id, ((await (await asAnna.get('/v1/me')).json()) as { id: string }).id)
  await call(asAnna, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: 'the sent text' })
  const chat = `/w/${workspaceId}/c/${channel.conversationId}`
  const context = page.context()

  await logIn(page, anna.email)
  await page.goto(chat)
  const article = page.getByRole('article').filter({ hasText: 'the sent text' })
  const photo = article.locator('img[src*="/avatar"]')
  await expect(photo).toHaveJSProperty('naturalWidth', 1)
  const address = (await photo.getAttribute('src'))!
  // This browser's push subscription, made with A's own session.
  const curve = createECDH('prime256v1')
  curve.generateKeys()
  const endpoint = `https://push.example.com/send/${randomUUID()}`
  const subscribed = await page.evaluate(async (body) => (await fetch('/v1/me/push-subscriptions', { method: 'POST', headers: { 'x-penfii-client': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })).status,
    { endpoint, keys: { p256dh: curve.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } })
  expect(subscribed).toBeLessThan(300)
  const annasCookies = await context.cookies()

  await article.hover()
  await article.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  await page.locator('.edit-box textarea').fill(PRIVATE)
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((key) => key.includes('keptEdit')))).toBe(true)

  const second = await context.newPage()
  watchPage(second)
  await second.goto(`/w/${workspaceId}`)
  await expect(second.getByRole('button', { name: anna.name })).toBeVisible()
  await page.close()

  allowProblem(/ERR_INTERNET_DISCONNECTED|ERR_FAILED|WebSocket|ws:\/\/|Failed to fetch|Load failed|NetworkError|status of 40[14]|401 GET|\/avatar|session\/logout|WebKit encountered an internal error/)
  // Firefox ends a request that finds the browser offline with NS_ERROR_OFFLINE, where Chromium says
  // ERR_INTERNET_DISCONNECTED (above): the reads the open page had on their way when the line went.
  if (browserName === 'firefox') allowProblem(/^request failed: (GET|POST) \S+\/v1\/\S+ \(NS_ERROR_OFFLINE\)$/)
  await context.setOffline(true)
  await second.getByRole('button', { name: anna.name }).click()
  await second.getByRole('menu', { name: anna.name }).getByRole('menuitem', { name: 'Sign out' }).click()
  // The warning names what was not sent. Opened from the menu it is a dialog of its own width, not a list of menu items.
  const warning = second.getByRole('dialog')
  await expect(warning).toContainText('1 message edit(s)')
  expect((await warning.getByRole('heading').boundingBox())!.height, 'the title is on one line').toBeLessThan(40)
  await warning.getByRole('button', { name: 'Remove and sign out' }).click()
  await expect(second).toHaveURL(/\/login/)

  // The connection is back, but the sign-out still does not reach the server: B signs in before it can.
  await context.route('**/v1/session/logout', (route) => route.abort('internetdisconnected'))
  await context.setOffline(false)
  await logIn(second, ben.email)
  await context.unroute('**/v1/session/logout')
  await second.reload()
  // B shares no Workspace with anybody: the page that says so is what this account sees.
  await expect(second.getByRole('heading', { name: /No workspaces yet|Waiting for an invitation/ })).toBeVisible()

  const me = await second.evaluate(async () => (await (await fetch('/v1/me', { headers: { 'x-penfii-client': '1' } })).json()) as { id: string })
  expect(me.id, 'B stays signed in').toBe(benId)
  const old = await playwright.newContext({ baseURL: ORIGIN(), ignoreHTTPSErrors: true, storageState: { cookies: annasCookies, origins: [] } })
  expect((await old.get('/v1/me')).status(), 'A’s session has ended').toBe(401)
  const again = await deviceOf(anna.email)
  const left = ((await (await again.get('/v1/me/push-subscriptions')).json()) as { items: unknown[] }).items
  expect(left, 'A’s push subscription of this browser is gone').toEqual([])

  expect(await second.evaluate(async (url) => (await fetch(url)).status, address), 'A’s photo').toBe(404)
  await expect(second.getByRole('button', { name: 'Continue editing' })).toHaveCount(0)
  await expect(second.getByText(PRIVATE)).toHaveCount(0)
  // 'Remove and sign out' removed what was written.
  const stored = await second.evaluate((text) => Object.entries(localStorage).filter(([, value]) => (value as string).includes(text)).map(([key]) => key), PRIVATE)
  expect(stored).toEqual([])
  await Promise.all([asAnna.dispose(), asBen.dispose(), old.dispose(), again.dispose()])
})
