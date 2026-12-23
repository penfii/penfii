import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'

// PFI-227 (cache x revocation): answers stay current for 30 seconds to 5 minutes (PFI-201), and access that is taken
// away still leaves the screen at once. A cached screen may show for a few milliseconds before its refusal arrives
// (as before PFI-201); what is checked is that nothing stays. Person B holds every screen twice: open in a tab of its own, and visited and left
// in one more tab, which goes back while its answers are still current. Person A takes the access away.

const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

type Area = 'board' | 'ticket' | 'projectDoc' | 'projectChannel' | 'privateChannel' | 'restrictedDoc' | 'projectPeople' | 'channelPeople' | 'invitations' | 'members' | 'audit'
type Screen = { url: string; /** What must be on the screen while B may see it, and nowhere afterwards. */ secret: string; write?: { method: string; path: string; data: unknown } }

async function seed(owner: APIRequestContext, workspaceId: string, person: string, admin: boolean, mate: { email: string; name: string }) {
  const { items } = await call<{ items: Array<{ userId?: string; id?: string; email: string }> }>(owner, 'GET', `/v1/workspaces/${workspaceId}/members`)
  const found = items.find((member) => member.email === mate.email)!
  const mateId = (found.userId ?? found.id)!
  const tag = randomUUID().slice(0, 8)
  const s = (what: string) => `zq${what}${tag}`
  const project = await call<{ id: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/projects`, { name: `QA cache ${tag}`, teamIds: [], ticketPrefix: `Q${tag.slice(0, 7).toUpperCase()}` })
  // Project Admin and channel Manager: the roles that are shown the lists of people.
  await call(owner, 'PUT', `/v1/projects/${project.id}/grants/${person}`, { role: 'ADMIN' })
  const ticket = await call<{ id: string }>(owner, 'POST', `/v1/projects/${project.id}/tickets`, { title: s('card'), descriptionMd: s('detail') })
  const projectDoc = await call<{ id: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: s('page'), visibility: 'PROJECT', projectId: project.id, scopeProjectId: project.id, contentMd: s('pagebody') })
  const restricted = await call<{ id: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: s('closed'), visibility: 'RESTRICTED', contentMd: s('closedbody'), participants: [{ userId: person, role: 'EDITOR' }] })
  const shared = await call<{ id: string; conversationId?: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/channels`, { name: s('proj'), visibility: 'PUBLIC', projectId: project.id })
  await call(owner, 'POST', `/v1/conversations/${shared.conversationId ?? shared.id}/messages`, { bodyMd: s('projsaid'), threadRootId: null, replyToId: null })
  const hidden = await call<{ id: string; conversationId?: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/channels`, { name: s('priv'), visibility: 'PRIVATE' })
  await call(owner, 'PUT', `/v1/channels/${hidden.id}/members/${person}`)
  await call(owner, 'PUT', `/v1/channels/${hidden.id}/members/${mateId}`)
  await call(owner, 'PATCH', `/v1/channels/${hidden.id}/members/${person}`, { role: 'MANAGER' })
  await call(owner, 'PUT', `/v1/projects/${project.id}/grants/${mateId}`, { role: 'VIEWER' })
  await call(owner, 'POST', `/v1/conversations/${hidden.conversationId ?? hidden.id}/messages`, { bodyMd: s('privsaid'), threadRootId: null, replyToId: null })
  const invited = `${s('invite')}@example.test`
  if (admin) await call(owner, 'POST', `/v1/workspaces/${workspaceId}/invitations`, { email: invited, role: 'MEMBER' })

  const w = `/w/${workspaceId}`
  const message = (conversationId: string) => ({ method: 'POST', path: `/v1/conversations/${conversationId}/messages`, data: { bodyMd: 'after', threadRootId: null, replyToId: null } })
  const screens: Record<Area, Screen> = {
    board: { url: `${w}/projects/${project.id}/work`, secret: s('card'), write: { method: 'POST', path: `/v1/projects/${project.id}/tickets`, data: { title: 'after' } } },
    ticket: { url: `${w}/projects/${project.id}/work?panel=ticket:${ticket.id}`, secret: s('detail'), write: { method: 'POST', path: `/v1/tickets/${ticket.id}/comments`, data: { bodyMd: 'after' } } },
    projectDoc: { url: `${w}/docs?doc=${projectDoc.id}`, secret: s('pagebody'), write: { method: 'PUT', path: `/v1/docs/${projectDoc.id}/content`, data: { expectedRevisionNo: 1, title: 'after', contentMd: 'after' } } },
    projectChannel: { url: `${w}/projects/${project.id}/chat/${shared.id}`, secret: s('projsaid'), write: message(shared.conversationId ?? shared.id) },
    privateChannel: { url: `${w}/c/${hidden.id}`, secret: s('privsaid'), write: message(hidden.conversationId ?? hidden.id) },
    restrictedDoc: { url: `${w}/docs?doc=${restricted.id}`, secret: s('closedbody'), write: { method: 'PUT', path: `/v1/docs/${restricted.id}/content`, data: { expectedRevisionNo: 1, title: 'after', contentMd: 'after' } } },
    // The people lists: the name of a third person, who is in the Project and the private channel.
    projectPeople: { url: `${w}/projects/${project.id}/settings`, secret: mate.name, write: { method: 'PUT', path: `/v1/projects/${project.id}/grants/${mateId}`, data: { role: 'EDITOR' } } },
    channelPeople: { url: `${w}/c/${hidden.id}?settings=1&members=1`, secret: mate.name, write: { method: 'PUT', path: `/v1/channels/${hidden.id}/members/${mateId}` , data: {} } },
    members: { url: `${w}/settings/admin/members`, secret: accountA.email, write: { method: 'PATCH', path: `/v1/workspaces/${workspaceId}/members/${mateId}`, data: { role: 'ADMIN' } } },
    audit: { url: `${w}/settings/admin/audit`, secret: invited, write: { method: 'POST', path: `/v1/workspaces/${workspaceId}/invitations`, data: { email: `audit-${tag}@example.test`, role: 'MEMBER' } } },
    invitations: { url: `${w}/settings/admin/invitations`, secret: invited, write: { method: 'POST', path: `/v1/workspaces/${workspaceId}/invitations`, data: { email: `after-${tag}@example.test`, role: 'MEMBER' } } },
  }
  return { projectId: project.id, hiddenId: hidden.id, restrictedId: restricted.id, screens }
}

/** Everything a person could read on the page: its text and what its fields hold. */
const readable = (page: Page) => page.evaluate(() => [document.title, document.body.innerText, ...Array.from(document.querySelectorAll('input, textarea'), (field) => (field as HTMLInputElement).value)].join('\n'))

/** Goes to another address of the app as a link does: the document, and with it what the app holds in memory, stays. */
const goWithin = (page: Page, url: string) => page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')) }, url)

/**
 * Lets the page's `Date` run at a tenth of the speed, so that the 30 seconds an answer stays current at least are 300 real
 * ones, more than a test may take: however slow the machine, the screens visited are gone back to while still current. The
 * clock must not stand still (the app orders reads by it), so it keeps rising, in fractions of a millisecond.
 */
const slowDate = (page: Page) => page.addInitScript(() => {
  const Real = Date
  const origin = Real.now()
  const now = () => origin + performance.now() / 10
  window.Date = class extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(now())
      else super(...(args as [number]))
    }

    static override now() {
      return now()
    }
  } as DateConstructor
})

/** The person's user socket can be cut and given back; while cut, no new one gets through. */
async function cuttable(context: BrowserContext) {
  let cut = false
  const open = new Set<{ close: () => Promise<void> }>()
  await context.routeWebSocket(/\/v1\/ws\/user/, (socket) => {
    if (cut) return void socket.close()
    socket.connectToServer()
    open.add(socket)
  })
  return {
    cut: async () => { cut = true; await Promise.all([...open].map((socket) => socket.close())); open.clear() },
    restore: () => { cut = false },
  }
}

type Change = {
  name: string
  admin?: boolean
  /** The screens B loses. */
  lost: Area[]
  /** The screens B keeps, but may no longer write on. */
  readOnly?: Area[]
  signedOut?: boolean
  /** Hold the lost screens only one way: left open in tabs of their own, or visited and left. */
  only?: 'open' | 'visited'
  apply: (w: { owner: APIRequestContext; own: APIRequestContext; workspaceId: string; personId: string; email: string; name: string; data: Awaited<ReturnType<typeof seed>> }) => Promise<unknown>
}

const everything: Area[] = ['board', 'ticket', 'projectDoc', 'projectChannel', 'privateChannel', 'restrictedDoc', 'projectPeople', 'channelPeople']
const administration: Area[] = ['invitations', 'members', 'audit']
const changes: Change[] = [
  { name: 'removed from the Project', lost: ['board', 'ticket', 'projectDoc', 'projectChannel', 'projectPeople'], apply: ({ owner, data, personId }) => call(owner, 'DELETE', `/v1/projects/${data.projectId}/grants/${personId}`) },
  { name: 'Project role lowered to Viewer', lost: [], readOnly: ['board'], apply: ({ owner, data, personId }) => call(owner, 'PUT', `/v1/projects/${data.projectId}/grants/${personId}`, { role: 'VIEWER' }) },
  { name: 'removed from the private channel', lost: ['privateChannel', 'channelPeople'], apply: ({ owner, data, personId }) => call(owner, 'DELETE', `/v1/channels/${data.hiddenId}/members/${personId}`) },
  { name: 'removed from the Doc participants', lost: ['restrictedDoc'], apply: async ({ owner, data }) => call(owner, 'PUT', `/v1/docs/${data.restrictedId}/participants`, { participants: [{ userId: (await call<{ id: string }>(owner, 'GET', '/v1/me')).id, role: 'MANAGER' }] }) },
  // PFI-201: the administration's lists were served from the cache to a person who had just lost the role.
  { name: 'Workspace role lowered from Admin, screens visited and left', admin: true, only: 'visited', lost: administration, apply: ({ owner, workspaceId, personId }) => call(owner, 'PATCH', `/v1/workspaces/${workspaceId}/members/${personId}`, { role: 'MEMBER' }) },
  { name: 'Workspace role lowered from Admin, screens left open', admin: true, only: 'open', lost: ['invitations', 'audit'], apply: ({ owner, workspaceId, personId }) => call(owner, 'PATCH', `/v1/workspaces/${workspaceId}/members/${personId}`, { role: 'MEMBER' }) },
  { name: 'removed from the Workspace', admin: true, lost: [...everything, ...administration], apply: ({ owner, workspaceId, personId }) => call(owner, 'DELETE', `/v1/workspaces/${workspaceId}/members/${personId}`) },
  {
    name: 'password changed on another device', admin: true, signedOut: true, lost: [...everything, ...administration],
    apply: ({ own, email, name }) => call(own, 'PATCH', '/v1/me', { displayName: name, email, currentPassword: passwordFor(email), newPassword: `Other-${randomUUID()}` }),
  },
  { name: 'account disabled', admin: true, signedOut: true, lost: [...everything, ...administration], apply: ({ owner, workspaceId, personId }) => call(owner, 'PUT', `/v1/workspaces/${workspaceId}/members/${personId}/account`, { disabled: true }) },
]

for (const change of changes) {
  for (const socket of ['connected', 'cut during the change'] as const) {
    test(`B ${change.name}, user socket ${socket}: nothing lost stays readable`, async ({ browser, request }) => {
      test.setTimeout(240_000)
      const ownerApi = await apiAs(request, accountA.email)
      const workspaceId = await ownerApi.workspaceId()
      const person = await ownerApi.newPerson(workspaceId, 'cache', change.admin ? 'ADMIN' : 'MEMBER')
      // B's other device: a sign-in of its own, which the browser's does not share.
      const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
      const personId = (await (await apiAs(own, person.email)).me()).id
      const mate = await ownerApi.newPerson(workspaceId, 'mate')
      const data = await seed(request, workspaceId, personId, change.admin === true, mate)
      const areas = [...change.lost, ...(change.readOnly ?? [])]
      const secrets = change.lost.map((area) => data.screens[area].secret)

      const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block' })
      const errors: string[] = []
      context.on('weberror', (error) => errors.push(error.error().message))
      try {
        const link = await cuttable(context)
        const away = `/w/${workspaceId}/drafts`
        const cached = await context.newPage()
        await slowDate(cached)
        await logIn(cached, person.email)
        const open = new Map<Area, Page>()
        for (const area of change.only === 'visited' ? [] : areas) {
          const tab = await context.newPage()
          const ready = userSocketReady(tab)
          await tab.goto(data.screens[area].url)
          await ready
          await expect.poll(() => readable(tab), { message: `${area} before the change` }).toContain(data.screens[area].secret)
          open.set(area, tab)
        }
        const cachedReady = userSocketReady(cached)
        await cached.goto(away)
        await cachedReady
        for (const area of change.only === 'open' ? [] : areas) {
          await goWithin(cached, data.screens[area].url)
          await expect.poll(() => readable(cached), { message: `${area} visited` }).toContain(data.screens[area].secret)
          await cached.waitForLoadState('networkidle')
        }
        await goWithin(cached, away)
        await expect.poll(async () => { const text = await readable(cached); return secrets.filter((secret) => text.includes(secret)) }, { message: 'left behind' }).toEqual([])

        if (socket !== 'connected') await link.cut()
        await change.apply({ owner: request, own, workspaceId, personId, email: person.email, name: person.name, data })
        if (socket !== 'connected') {
          // Its next write is refused while the screen may not know yet.
          await refusedWrites(context.request, change, data)
          // A session that is over stays refused. The route does that itself: in Firefox a routed socket whose server
          // handshake is refused is told neither "open" nor "close", which no browser does without the route.
          if (!change.signedOut) link.restore()
        }

        // Open screens, with no focus and no navigation.
        const changed = Date.now()
        for (const area of change.only === 'visited' ? [] : change.lost) {
          const tab = open.get(area)!
          await expect.soft.poll(async () => (await readable(tab)).includes(data.screens[area].secret), { message: `${area}: still readable on the open screen`, timeout: 45_000 }).toBe(false)
          test.info().annotations.push({ type: 'open screen cleared', description: `${area} ${Date.now() - changed} ms` })
          console.log(`cleared ${change.name} [${socket}] ${area} ${Date.now() - changed} ms`)
          if (change.signedOut) await expect.soft(tab, `${area}: open screen of a signed-out person`).toHaveURL(/\/login/)
        }
        // Screens visited and left, reached again inside the fresh time.
        for (const area of change.only === 'open' ? [] : change.lost) {
          await goWithin(cached, data.screens[area].url)
          await cached.waitForLoadState('networkidle')
          await expect.soft.poll(async () => (await readable(cached)).includes(data.screens[area].secret), { message: `${area}: still readable when gone back to` }).toBe(false)
        }
        await refusedWrites(context.request, change, data)
        for (const area of change.readOnly ?? []) {
          await expect.soft.poll(() => readable(open.get(area)!), { message: `${area}: a Viewer still reads it` }).toContain(data.screens[area].secret)
        }
        expect.soft(errors, 'uncaught page errors').toEqual([])
      } finally {
        await context.close()
        await own.dispose()
      }
    })
  }
}

async function refusedWrites(request: APIRequestContext, change: Change, data: Awaited<ReturnType<typeof seed>>) {
  for (const area of [...change.lost, ...(change.readOnly ?? [])]) {
    const write = data.screens[area].write!
    const response = await request.fetch(write.path, { method: write.method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: write.data })
    expect.soft(change.signedOut ? [401] : [403, 404], `${area}: B's next write`).toContain(response.status())
    expect.soft(((await response.json().catch(() => ({}))) as { code?: string }).code, `${area}: the refusal says why`).toBeTruthy()
  }
}

// What a person may do, without losing the screen: the control is offered or not once the server has said so, on the
// screen left open and on the one gone back to, with no focus and no reload.
type Control = {
  name: string
  url: string
  /** The screen is there, whatever the person may do on it: the absence of a control means nothing without it. */
  there: (page: Page) => Locator
  control: (page: Page) => Locator
  /** A screen left open keeps what it offered until a focus: its list is only marked out of date, not read at once. */
  openUntilFocus?: boolean
}

type Fixture = { workspaceId: string; personId: string; projectId: string; teamId: string; tag: string; card: string; blocked: string }

async function permissionSeed(owner: APIRequestContext, workspaceId: string, personId: string): Promise<Fixture> {
  const ownerId = (await call<{ id: string }>(owner, 'GET', '/v1/me')).id
  const tag = randomUUID().slice(0, 8)
  const project = await call<{ id: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/projects`, { name: `QA rights ${tag}`, teamIds: [], ticketPrefix: `R${tag.slice(0, 7).toUpperCase()}` })
  const card = await call<{ id: string }>(owner, 'POST', `/v1/projects/${project.id}/tickets`, { title: `zqcard${tag}` })
  const blocked = await call<{ id: string }>(owner, 'POST', `/v1/projects/${project.id}/tickets`, { title: `zqblocked${tag}` })
  await call(owner, 'POST', `/v1/tickets/${blocked.id}/dependencies`, { predecessorId: card.id, kind: 'BLOCKS' })
  const team = await call<{ id: string }>(owner, 'POST', `/v1/workspaces/${workspaceId}/teams`, { name: `QA team ${tag}`, members: [{ userId: ownerId, role: 'MANAGER' }] })
  await call(owner, 'PUT', `/v1/workspaces/${workspaceId}/teams/${team.id}/members/${personId}`, { role: 'MEMBER' })
  await call(owner, 'PUT', `/v1/projects/${project.id}/teams/${team.id}`)
  return { workspaceId, personId, projectId: project.id, teamId: team.id, tag, card: card.id, blocked: blocked.id }
}

const work = (f: Fixture) => `/w/${f.workspaceId}/projects/${f.projectId}/work`
const boardControls = (f: Fixture): Control[] => [
  { name: 'Board: creating', url: work(f), there: (page) => page.getByText(`zqcard${f.tag}`).first(), control: (page) => page.locator('.quick-add-label').first() },
  { name: 'Board: dragging', url: work(f), there: (page) => page.getByText(`zqcard${f.tag}`).first(), control: (page) => page.locator('.page-scroll [draggable="true"], main [draggable="true"]').first() },
  { name: 'Ticket panel: editing', url: `${work(f)}?panel=ticket:${f.card}`, there: (page) => page.locator('.ticket-section.dependencies'), control: (page) => page.locator('.ticket-section.dependencies select, .ticket-section.dependencies .btn').first() },
]
const designated = (f: Fixture): Control[] => [
  { name: 'dependency waiver', url: `${work(f)}?panel=ticket:${f.blocked}`, there: (page) => page.locator('.ticket-section.dependencies'), control: (page) => page.getByRole('button', { name: 'Waive', exact: true }) },
  { name: 'key Docs (pins)', url: `/w/${f.workspaceId}/projects/${f.projectId}/docs`, there: (page) => page.getByRole('heading', { name: /key docs/i }), control: (page) => page.getByRole('button', { name: 'Manage key docs' }), openUntilFocus: true },
]
const teamControls = (f: Fixture): Control[] => {
  const url = `/w/${f.workspaceId}/directory/teams/${f.teamId}`
  const there = (page: Page) => page.getByRole('heading', { name: new RegExp(`QA team ${f.tag}`) })
  return [
    { name: 'Team: the manager badge', url, there, control: (page) => page.getByText('I manage this team') },
    { name: 'Team: choosing members to remove', url, there, control: (page) => page.getByRole('checkbox', { name: /^Select / }).first() },
  ]
}
const participation = (owner: APIRequestContext, f: Fixture, role: string) => call(owner, 'PUT', `/v1/projects/${f.projectId}/teams/${f.teamId}/participation`, { role })
const designation = (owner: APIRequestContext, f: Fixture, on: boolean) => call(owner, 'PUT', `/v1/projects/${f.projectId}/members/${f.personId}/designation`, { canWaiveDependencies: on, canManagePins: on })
const teamRole = (owner: APIRequestContext, f: Fixture, role: string) => call(owner, 'PUT', `/v1/workspaces/${f.workspaceId}/teams/${f.teamId}/members/${f.personId}`, { role })

const permissions: Array<{ name: string; controls: (f: Fixture) => Control[]; offered: boolean; before: (owner: APIRequestContext, f: Fixture) => Promise<unknown>; apply: (owner: APIRequestContext, f: Fixture) => Promise<unknown> }> = [
  { name: 'Team lowered from Editor to Viewer in the Project', controls: boardControls, offered: false, before: (o, f) => participation(o, f, 'EDITOR'), apply: (o, f) => participation(o, f, 'VIEWER') },
  { name: 'Team raised from Viewer to Editor in the Project', controls: boardControls, offered: true, before: (o, f) => participation(o, f, 'VIEWER'), apply: (o, f) => participation(o, f, 'EDITOR') },
  {
    name: 'designation taken', controls: designated, offered: false,
    before: async (o, f) => {
      await call(o, 'PUT', `/v1/projects/${f.projectId}/grants/${f.personId}`, { role: 'EDITOR' })
      await designation(o, f, true)
    },
    apply: (o, f) => designation(o, f, false),
  },
  { name: 'Team Manager made Member', controls: teamControls, offered: false, before: (o, f) => teamRole(o, f, 'MANAGER'), apply: (o, f) => teamRole(o, f, 'MEMBER') },
]

for (const change of permissions) {
  test(`B ${change.name}: open and revisited screens follow`, async ({ browser, request }) => {
    test.setTimeout(240_000)
    const ownerApi = await apiAs(request, accountA.email)
    const workspaceId = await ownerApi.workspaceId()
    const person = await ownerApi.newPerson(workspaceId, 'rights')
    const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
    const personId = (await (await apiAs(own, person.email)).me()).id
    await own.dispose()
    const fixture = await permissionSeed(request, workspaceId, personId)
    await change.before(request, fixture)
    const controls = change.controls(fixture)

    const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block' })
    const show = async (page: Page, control: Control, offered: boolean) => {
      await expect(control.there(page), `${control.name}: the screen`).toBeVisible()
      await expect(control.control(page), `${control.name} before the change`).toBeVisible({ visible: offered })
    }
    try {
      const away = `/w/${workspaceId}/drafts`
      const cached = await context.newPage()
      await slowDate(cached)
      await logIn(cached, person.email)
      const open: Page[] = []
      for (const control of controls) {
        const tab = await context.newPage()
        const ready = userSocketReady(tab)
        await tab.goto(control.url)
        await ready
        await show(tab, control, !change.offered)
        await tab.waitForLoadState('networkidle')
        open.push(tab)
      }
      const cachedReady = userSocketReady(cached)
      await cached.goto(away)
      await cachedReady
      for (const control of controls) {
        await goWithin(cached, control.url)
        await show(cached, control, !change.offered)
        await cached.waitForLoadState('networkidle')
        await goWithin(cached, away)
      }

      // The tab that goes back has heard of the change once it reads the Space again, after it marked what it holds as out
      // of date. A server that says nothing never gets there: the checks below then say what stayed.
      const heard = cached.waitForResponse((response) => response.url().endsWith('/space'), { timeout: 15_000 }).catch(() => null)
      await change.apply(request, fixture)
      const changed = Date.now()
      for (const [index, control] of controls.entries()) {
        if (control.openUntilFocus) continue
        const tab = open[index]!
        await expect.soft(control.control(tab), `${control.name}: on the open screen`).toBeVisible({ visible: change.offered, timeout: 30_000 })
        console.log(`followed ${change.name} open ${control.name} ${Date.now() - changed} ms`)
        await expect.soft(control.there(tab), `${control.name}: the open screen stays`).toBeVisible()
      }
      await heard
      for (const control of controls) {
        await goWithin(cached, control.url)
        await cached.waitForLoadState('networkidle')
        await expect.soft(control.there(cached), `${control.name}: the screen gone back to`).toBeVisible()
        await expect.soft(control.control(cached), `${control.name}: on the screen gone back to`).toBeVisible({ visible: change.offered })
        await goWithin(cached, away)
      }
    } finally {
      await context.close()
    }
  })
}
