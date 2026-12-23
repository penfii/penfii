import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'

// PFI-201: an answer is served as current only while the socket that would tell of a change is up. Person B visits and
// leaves the Docs home, a Board, a restricted Doc and the invitations; B's sockets are cut and stay cut (as behind a proxy that drops
// WebSockets while HTTP works; a Board or Doc socket of its own would force a read); person A takes the access away.
// One tab a screen, each with its own answers: what one tab writes (a visit recorded) would mark the others' as old. B goes back while the answers would still be current: each screen is read again and shows the refusal.

const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

/** The page's `Date` runs at a tenth of the speed: the screens are gone back to while still current, however slow the machine. */
const slowDate = (page: Page) => page.addInitScript(() => {
  const Real = Date
  const origin = Real.now()
  const now = () => origin + performance.now() / 10
  window.Date = class extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(now())
      else super(...(args as [number]))
    }
    static override now() { return now() }
  } as DateConstructor
})

const readable = (page: Page) => page.evaluate(() => [document.title, document.body.innerText].join('\n'))
const goWithin = (page: Page, url: string) => page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')) }, url)

test('B with the sockets cut for good goes back to screens taken away: nothing of them is shown', async ({ browser, request }) => {
  const ownerApi = await apiAs(request, accountA.email)
  const workspaceId = await ownerApi.workspaceId()
  const ownerId = (await ownerApi.me()).id
  const person = await ownerApi.newPerson(workspaceId, 'down', 'ADMIN')
  const { items } = await call<{ items: Array<{ userId?: string; id?: string; email: string }> }>(request, 'GET', `/v1/workspaces/${workspaceId}/members`)
  const found = items.find((member) => member.email === person.email)!
  const personId = (found.userId ?? found.id)!
  const tag = randomUUID().slice(0, 8)
  const project = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/projects`, { name: `QA down ${tag}`, teamIds: [], ticketPrefix: `D${tag.slice(0, 7).toUpperCase()}` })
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })
  await call(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `zqcard${tag}` })
  const doc = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `zqclosed${tag}`, visibility: 'RESTRICTED', contentMd: `zqbody${tag}`, participants: [{ userId: personId, role: 'EDITOR' }] })
  const invited = `zqinvite${tag}@example.test`
  await call(request, 'POST', `/v1/workspaces/${workspaceId}/invitations`, { email: invited, role: 'MEMBER' })
  const screens = [
    { name: 'Docs home', url: `/w/${workspaceId}/docs`, secrets: [`zqclosed${tag}`], refused: 'Docs home' },
    { name: 'Board', url: `/w/${workspaceId}/projects/${project.id}/work`, secrets: [`zqcard${tag}`], refused: 'You are not part of this project.' },
    { name: 'restricted Doc', url: `/w/${workspaceId}/docs?doc=${doc.id}`, secrets: [`zqclosed${tag}`, `zqbody${tag}`], refused: 'This page cannot be opened' },
    { name: 'invitations', url: `/w/${workspaceId}/settings/admin/invitations`, secrets: [invited], refused: 'Your role and team membership are set by a workspace admin' },
  ]

  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block' })
  try {
    const errors: string[] = []
    context.on('weberror', (error) => errors.push(error.error().message))
    let cut = false
    const open = new Set<{ close: () => Promise<void> }>()
    await context.routeWebSocket(/\/v1\/ws\//, (socket) => {
      if (cut) return void socket.close()
      socket.connectToServer()
      open.add(socket)
    })
    const away = `/w/${workspaceId}/drafts`
    const tabs: Page[] = []
    for (const screen of screens) {
      const tab = await context.newPage()
      await slowDate(tab)
      if (tabs.length === 0) await logIn(tab, person.email)
      tabs.push(tab)
      const ready = userSocketReady(tab)
      await tab.goto(away)
      await ready
      await goWithin(tab, screen.url)
      for (const secret of screen.secrets) await expect.poll(() => readable(tab), { message: `${screen.name} visited` }).toContain(secret)
      await tab.waitForLoadState('networkidle')
      await goWithin(tab, away)
      await expect.poll(async () => (await readable(tab)).includes(screen.secrets[0]!), { message: `${screen.name} left` }).toBe(false)
    }

    cut = true
    await Promise.all([...open].map((socket) => socket.close()))
    await call(request, 'DELETE', `/v1/projects/${project.id}/grants/${personId}`)
    await call(request, 'PUT', `/v1/docs/${doc.id}/participants`, { participants: [{ userId: ownerId, role: 'MANAGER' }] })
    await call(request, 'PATCH', `/v1/workspaces/${workspaceId}/members/${personId}`, { role: 'MEMBER' })

    for (const [index, screen] of screens.entries()) {
      const tab = tabs[index]!
      await goWithin(tab, screen.url)
      await expect.soft
        .poll(async () => { const text = await readable(tab); return { refused: text.includes(screen.refused), shown: screen.secrets.filter((secret) => text.includes(secret)) } }, { message: `${screen.name} gone back to` })
        .toEqual({ refused: true, shown: [] })
    }
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
})
