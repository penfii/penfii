import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { Browser, BrowserContext, Page, Request } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs } from '../support/api'
import { evidencePath } from '../support/evidence'

// PFI-137: the first `user.ready` of a page used to read everything that depends on access again (the Space, the Inbox, the
// lists and what the route shows), cancelling reads that were still on the wire. `/v1/me` and `user.ready` now carry a version
// of the person's access, and the client leaves everything alone when they are the same. The first test loads four routes
// in a fresh browser context each, checks that both carry the same version and that nothing was cancelled, and keeps the
// number of requests and bytes as evidence (`evidence/pfi137-access-version/<engine>/cold-load.json`). How many reads a
// catch-up adds depends on how far the page has got when the frame comes, so the counts are not asserted; the order in which
// the client reads again, or does not, is covered by `userSocket.test.tsx`.

type Counted = { requests: number; bytes: number; repeated: string[]; afterReady: string[]; failed: string[]; versions: string[] }

/** A browser context of its own, signed in without a page, given to `run` and closed after it. */
async function signInOnly<T>(browser: Browser, email: string, run: (context: BrowserContext) => Promise<T>): Promise<T> {
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const login = await context.request.post('/v1/session/login', { headers: { 'x-penfii-client': '1' }, data: { email, password: passwordFor(email) } })
    expect(login.ok(), await login.text()).toBe(true)
    return await run(context)
  } finally {
    await context.close()
  }
}

async function coldLoad(page: Page, url: string): Promise<Counted> {
  const seen = new Map<string, number>()
  const failed: string[] = []
  const open = new Set<Request>()
  let requests = 0
  let isReady = false
  const afterReady: string[] = []
  const versions: string[] = []
  page.on('response', (response) => {
    if (new URL(response.url()).pathname !== '/v1/me') return
    void response.json().then((body: { accessVersion?: string }) => versions.push(`me ${body.accessVersion}`), () => undefined)
  })
  let bytes = 0
  const pending: Array<Promise<void>> = []
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url())
    if (!pathname.startsWith('/v1/') || pathname.startsWith('/v1/ws')) return
    open.add(request)
    if (request.method() !== 'GET') return
    requests += 1
    if (isReady) afterReady.push(pathname)
    seen.set(pathname + search, (seen.get(pathname + search) ?? 0) + 1)
  })
  page.on('requestfinished', (request) => {
    if (!open.delete(request)) return
    pending.push(request.sizes().then((sizes) => { bytes += sizes.responseBodySize + sizes.responseHeadersSize }, () => undefined))
  })
  page.on('requestfailed', (request) => {
    if (open.delete(request)) failed.push(`${request.method()} ${new URL(request.url()).pathname} (${request.failure()?.errorText ?? ''})`)
  })
  const ready = new Promise<void>((resolve) => {
    page.on('websocket', (socket) => {
      if (socket.url().endsWith('/v1/ws/user')) socket.on('framereceived', (frame) => {
        if (String(frame.payload).includes('user.ready')) { isReady = true; versions.push(`ready ${String(frame.payload)}`); resolve() } else versions.push(`frame ${String(frame.payload)}`)
      })
    })
  })
  await page.goto(url)
  await ready
  // Nothing is on the wire for a moment: what the ready would have caused has started by now.
  await expect.poll(() => open.size, { message: 'no request on the wire' }).toBe(0)
  await page.waitForTimeout(500)
  await expect.poll(() => open.size).toBe(0)
  await Promise.all(pending)
  return { requests, bytes, repeated: [...seen].filter(([, count]) => count > 1).map(([path, count]) => `${path} x${count}`), afterReady, failed, versions }
}

test('a cold load of four routes gets the same access version from /v1/me and user.ready, and cancels nothing', async ({ browser, request, watchPage }, info) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `QA access ${tag}`)
  await owner.createTicket(project.id, `Seen ${tag}`)
  const doc = await owner.createDoc(workspaceId, `QA access page ${tag}`)
  const channel = await owner.createChannel(workspaceId, `qa-access-${tag}`)
  // The routes are loaded by a person made for this test. Every engine of a run writes as the same owner account at the same
  // time, and what one engine's setup does (a Project, a channel, a Doc) is announced to that account's open pages in the
  // others, which rightly read the Space again: a page of the shared account cannot be asked to cancel nothing.
  const person = await owner.newPerson(workspaceId, `cold${tag}`)
  const personId = await signInOnly(browser, person.email, async (context) => ((await (await context.request.get('/v1/me')).json()) as { id: string }).id)
  const granted = await request.fetch(`/v1/projects/${project.id}/grants/${personId}`, { method: 'PUT', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { role: 'VIEWER' } })
  expect(granted.ok(), await granted.text()).toBe(true)
  const routes: Record<string, string> = {
    home: `/w/${workspaceId}`,
    board: `/w/${workspaceId}/projects/${project.id}/work`,
    doc: `/w/${workspaceId}/docs?doc=${doc.id}`,
    channel: `/w/${workspaceId}/c/${channel.conversationId}`,
  }
  const measured: Record<string, Counted> = {}
  try {
    for (const [name, url] of Object.entries(routes)) {
      // A fresh browser context for each route: nothing is kept from the one before, as a person opening the link would have it.
      // Signed in through the context's own requests, so the page opens straight on the route: a page of the sign-in
      // (the Home screen) would still be reading when this one replaces it, and what it reads is cancelled by the navigation.
      measured[name] = await signInOnly(browser, person.email, async (context) => {
        const page = await context.newPage()
        watchPage(page)
        return coldLoad(page, url)
      })
      const [fromMe, fromReady] = [measured[name].versions.find((v) => v.startsWith('me '))?.slice(3), /"accessVersion":"([^"]+)"/.exec(measured[name].versions.find((v) => v.startsWith('ready ')) ?? '')?.[1]]
      expect(fromMe, `${name}: /v1/me carries the version`).toBeTruthy()
      expect(fromReady, `${name}: user.ready carries the same version`).toBe(fromMe)
      expect.soft(measured[name].failed, `${name}: a request that did not finish`).toEqual([])
    }
  } finally {
    writeFileSync(evidencePath(info, 'cold-load.json'), JSON.stringify(measured, null, 2))
  }
})
