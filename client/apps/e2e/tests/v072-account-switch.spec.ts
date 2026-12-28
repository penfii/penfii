import { randomUUID } from 'node:crypto'
import type { Page, Route } from '@playwright/test'
import { accountA, accountB, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { PUSH_BROWSER, pushDelivery, pushOwner, shownPushes } from '../support/push'
import { expect, test } from '../support/test'

/**
 * PFI-250, scenarios 5 and 8: one browser changes hands, with drafts in two tabs (PFI-245) and push switched on (PFI-237).
 * A real subscription needs a push service, so the page's `pushManager` is replaced by one that keeps a made-up
 * subscription, counts the attempts to end it and can refuse them; the server's list of devices is answered for the
 * person who "has" that subscription. The service worker, its record and the pushes are the real ones.
 */
test.use(PUSH_BROWSER)
test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium can deliver a push to a worker on demand')

const ENDPOINT = 'https://push.example.com/e2e-account-switch'

/** The replaced push manager keeps its state in localStorage under keys the app does not own, so it survives loads. */
async function replacePushManager(page: Page): Promise<void> {
  await page.context().addInitScript((endpoint) => {
    if (typeof PushManager === 'undefined') return
    const subscription = {
      endpoint,
      toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
      unsubscribe: async () => {
        localStorage.setItem('e2e.push.attempts', String(Number(localStorage.getItem('e2e.push.attempts') ?? '0') + 1))
        if (localStorage.getItem('e2e.push.refuse')) throw new Error('refused by the test')
        localStorage.removeItem('e2e.push.subscribed')
        return true
      },
    }
    PushManager.prototype.getSubscription = async () => (localStorage.getItem('e2e.push.subscribed') ? subscription as unknown as PushSubscription : null)
    PushManager.prototype.subscribe = async () => {
      localStorage.setItem('e2e.push.subscribed', '1')
      return subscription as unknown as PushSubscription
    }
  }, ENDPOINT)
}

const attempts = (page: Page) => page.evaluate(() => Number(localStorage.getItem('e2e.push.attempts') ?? '0'))
const subscribed = (page: Page) => page.evaluate(() => localStorage.getItem('e2e.push.subscribed') !== null)
const setFlag = (page: Page, key: string, on: boolean) => page.evaluate(([name, value]) => {
  if (value) localStorage.setItem(name as string, '1')
  else localStorage.removeItem(name as string)
}, [key, on] as const)

const LIST = '**/v1/me/push-subscriptions'
/**
 * The server's part for that subscription: its list of devices, and the registration that PFI-254 makes again after a
 * sign-in by the person it belongs to, so that the row names the new session. The made-up keys would be refused by the
 * real server, so both are answered here; `saved` collects what the app registered.
 */
const deviceList = (saved: string[]) => (route: Route) => {
  const row = { id: randomUUID(), endpoint: ENDPOINT, label: 'e2e', userAgent: null, createdAt: new Date().toISOString(), lastSuccessAt: null, lastFailureAt: null }
  if (route.request().method() === 'GET') return route.fulfill({ json: { items: [row] } })
  if (route.request().method() !== 'POST') return route.fallback()
  saved.push((route.request().postDataJSON() as { endpoint: string }).endpoint)
  return route.fulfill({ json: row })
}

/** The sign-in form of the page that is open: no load, so it is the same document that signed out. */
async function signInHere(page: Page, email: string): Promise<void> {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(passwordFor(email))
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page).not.toHaveURL(/\/login/)
  await expect(page.locator('.product-shell, .mobile-shell')).toBeVisible()
}

async function signOut(page: Page, name: string, removesDrafts: boolean): Promise<void> {
  await page.getByRole('button', { name, exact: true }).click()
  await page.getByRole('menu', { name }).getByRole('menuitem', { name: 'Sign out' }).click()
  if (removesDrafts) await page.getByRole('button', { name: 'Remove and sign out' }).click()
  await expect(page).toHaveURL(/\/login/)
}

/** Everything a person can read on the page, typed text included. */
const onScreen = (page: Page) => page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].map((field) => field.value)].join('\n'))
const inStorage = (page: Page) => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))

test('account switch with drafts in two tabs while unsubscribing and the server delete are refused (pushManager and device list replaced)', async ({ page, context, request, baseURL, watchPage, allowProblem }) => {
  const second = await (await apiAs(request, accountB.email)).me()
  // Signed in last: the data below is made as A.
  const owner = await apiAs(request, accountA.email)
  const first = await owner.me()
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `e2e-switch ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'e2e account switch')
  const tag = randomUUID().slice(0, 6)
  const [comment, docTitle] = [`comment-of-a-${tag}`, `doc-of-a-${tag}`]

  // The refused delete, and the reads of a tab that learns of the sign-out from the other one.
  allowProblem(/push-subscriptions|net::ERR_FAILED|\b401\b/)
  await replacePushManager(page)
  const { push, registered } = await pushDelivery(context, page, baseURL)
  // On the context, not the page: every tab checks the subscription against this list.
  const saved: string[] = []
  const listed = deviceList(saved)
  await context.route(LIST, listed)
  let deletes = 0
  await context.route(`${LIST}/*`, (route) => { deletes += 1; return route.abort() })

  await page.goto('/login')
  await setFlag(page, 'e2e.push.subscribed', true)
  await signInHere(page, accountA.email)
  await expect.poll(() => pushOwner(page)).toBe(first.id)
  await expect.poll(registered).toBe(true)
  // A's own subscription is registered again for this session.
  await expect.poll(() => saved).toContain(ENDPOINT)

  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await page.getByRole('complementary', { name: 'Ticket detail' }).getByRole('textbox', { name: 'Write a comment' }).fill(comment)
  const two = await context.newPage()
  watchPage(two)
  await two.goto(`/w/${workspaceId}/docs?draft=1`)
  await two.getByRole('textbox', { name: 'Title (required)' }).fill(docTitle)
  await expect.poll(() => inStorage(page)).toContain(comment)
  await expect.poll(() => inStorage(page)).toContain(docTitle)

  await setFlag(page, 'e2e.push.refuse', true)
  await signOut(page, accountA.name, true)
  expect(await attempts(page)).toBeGreaterThan(0)
  expect(deletes).toBeGreaterThan(0)
  await expect.poll(() => pushOwner(page)).toBe(null)
  await expect(two).toHaveURL(/\/login/)
  await context.unroute(LIST, listed)
  // Registrations are answered here: the made-up subscription must not reach the server's table (its keys are refused).
  let registrations = 0
  await context.route(LIST, (route) => (route.request().method() === 'POST'
    ? route.fulfill({ json: { id: randomUUID(), endpoint: ENDPOINT, label: 'e2e', userAgent: null, createdAt: new Date().toISOString(), lastSuccessAt: null, lastFailureAt: null, n: (registrations += 1) } })
    : route.fallback()))

  await signInHere(page, accountB.email)
  await expect.poll(() => pushOwner(page)).toBe(second.id)
  await page.reload()
  await two.reload()
  for (const words of [comment, docTitle]) {
    expect(await inStorage(page)).not.toContain(words)
    for (const tab of [page, two]) expect(await onScreen(tab)).not.toContain(words)
  }
  // The subscription of A is still in the browser; the worker alone keeps A's push from B.
  expect(await subscribed(page)).toBe(true)
  await push(first.id, `push-for-a-${tag}`, '/e2e-elsewhere')
  await push(second.id, `push-for-b-${tag}`, '/e2e-elsewhere')
  await expect.poll(() => shownPushes(page)).toContain(`push-for-b-${tag}`)
  expect(await shownPushes(page)).toEqual([`push-for-b-${tag}`])
  for (const tab of [page, two]) expect(await onScreen(tab)).not.toContain(`push-for-a-${tag}`)

  await setFlag(page, 'e2e.push.refuse', false)
  await signOut(page, accountB.name, false)
  expect(registrations).toBe(0)
  await signInHere(page, accountA.email)
  await expect.poll(() => pushOwner(page)).toBe(first.id)
  // A had push on here when signing out: it is made again, once.
  await expect.poll(() => registrations).toBe(1)
  expect(await subscribed(page)).toBe(true)
  await push(first.id, `again-for-a-${tag}`, '/e2e-elsewhere')
  await expect.poll(() => shownPushes(page)).toContain(`again-for-a-${tag}`)
})

// Since PFI-254 the server sends nothing to an ended session (server tests); what still reaches the browser, such as a
// message already on its way, is its owner's until someone else signs in.
test('a browser whose session ended still shows its owner’s pushes until someone else signs in, who ends the subscription (pushManager and device list replaced)', async ({ page, context, request, baseURL, playwright, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const person = await owner.newPerson(workspaceId, 'expired')
  const own = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true })
  const first = await (await apiAs(own, person.email)).me()
  const second = await (await apiAs(await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true }), accountB.email)).me()
  const tag = randomUUID().slice(0, 6)
  const target = `/w/${workspaceId}/inbox`

  // The pages of a session that has ended are answered 401.
  allowProblem(/\b401\b/)
  await replacePushManager(page)
  const { push, registered } = await pushDelivery(context, page, baseURL)
  const saved: string[] = []
  const listed = deviceList(saved)
  await context.route(LIST, listed)
  await page.goto('/login')
  await setFlag(page, 'e2e.push.subscribed', true)
  await signInHere(page, person.email)
  await expect.poll(() => pushOwner(page)).toBe(first.id)
  await expect.poll(registered).toBe(true)
  await expect.poll(() => saved).toContain(ENDPOINT)

  // A document of this origin that runs none of the app, so that nothing of the app hears of the end of the session.
  await page.goto('/sw.js')
  // The product's own "sign out all other devices", from a second session of the same test account.
  const ended = await own.delete('/v1/me/sessions', { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() } })
  expect(ended.ok(), await ended.text()).toBe(true)

  await push(first.id, `after-expiry-${tag}`, target)
  await expect.poll(() => shownPushes(page)).toEqual([`after-expiry-${tag}`])
  expect(await pushOwner(page)).toBe(first.id)
  // A notification cannot be clicked from here: what it would open is opened, and asks for a sign-in.
  const path = await page.evaluate(async () => ((await (await navigator.serviceWorker.ready).getNotifications())[0]?.data as { path: string }).path)
  expect(path).toBe(target)
  await page.goto(path)
  await expect(page).toHaveURL(/\/login/)

  await context.unroute(LIST, listed)
  // The next person's sign-in must not register the earlier person's subscription as theirs.
  const registeredBySecond: string[] = []
  context.on('request', (sent) => { if (sent.method() === 'POST' && sent.url().endsWith('/v1/me/push-subscriptions')) registeredBySecond.push(sent.url()) })
  await logIn(page, accountB.email)
  await expect.poll(() => pushOwner(page)).toBe(second.id)
  await expect.poll(() => subscribed(page)).toBe(false)
  expect(await attempts(page)).toBeGreaterThan(0)
  await expect.poll(() => shownPushes(page)).toEqual([])
  await push(first.id, `for-the-earlier-${tag}`, target)
  await push(second.id, `for-the-second-${tag}`, '/e2e-elsewhere')
  await expect.poll(() => shownPushes(page)).toContain(`for-the-second-${tag}`)
  expect(await shownPushes(page)).toEqual([`for-the-second-${tag}`])
  expect(registeredBySecond).toEqual([])
  await own.dispose()
})
