import { randomUUID } from 'node:crypto'
import { expect, test, type Page, type Response } from '@playwright/test'
import { conversationSocketReady, Journal, people, projectSocketReady, Stage, together, userSocketReady, type Actor, type EngineName } from '../support/multiUser'
import { passwordFor } from '../support/accounts'
import { pressInTicketFooter } from '../support/ticketFooter'

// Several people at once, each signed in in a browser context of their own, on different browser engines:
//   owner   -> Chromium   (workspace OWNER, makes and administers the Project)
//   member  -> Firefox    (MEMBER, Project editor, in the private channel)
//   member2 -> WebKit     (MEMBER, Project editor, not in the private channel)
//   outsider-> WebKit     (MEMBER, not in the Project; a second WebKit context)
//   admin   -> Chromium   (workspace ADMIN, not in the Project; a second Chromium context)
// It needs the five accounts (apps/e2e/seed-multi-user.sh) and all three engines, so it is opt-in:
// E2E_MULTI_USER=1. Actions that should happen at the same moment are started together and the test waits on what
// the screens and the network show, never on a fixed delay.

test.skip(!process.env.E2E_MULTI_USER, 'set E2E_MULTI_USER=1 (and make the accounts) to run the multi-user tests')
test.skip(({ browserName }) => browserName !== 'chromium', 'it launches its own engines; it runs once, under the chromium project')
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const baseURL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
const journal = new Journal(process.env.E2E_MU_LOG ?? `test-results/multi-user/run-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)
const stage = new Stage(journal, baseURL)
const stamp = Date.now().toString(36)
// E2E_MU_ENGINES=owner=webkit,member=chromium,member2=firefox moves people to other engines (to tell an engine's
// problem from the application's).
const assignment = new Map((process.env.E2E_MU_ENGINES ?? '').split(',').filter(Boolean).map((pair) => pair.split('=') as [string, EngineName]))
const engineFor = (key: string, fallback: EngineName): EngineName => assignment.get(key) ?? fallback

let owner: Actor, member: Actor, member2: Actor, outsider: Actor, admin: Actor
let workspaceId = ''
let workspaceName = ''
let projectId = ''
const room = { name: `mu-room-${stamp}`, id: '' }
const secret = { name: `mu-secret-${stamp}`, id: '' }
const ids: Record<string, string> = {}

const w = (path = '') => `${baseURL}/w/${workspaceId}${path}`
const projectUrl = (path = '') => w(`/projects/${projectId}${path}`)
const sidebar = (page: Page) => page.getByRole('complementary').first()
const projectCard = (page: Page, name: string) => page.locator('.result-list a.result-hit').filter({ hasText: name })
const notFound = (page: Page) => page.getByRole('heading', { name: 'This conversation cannot be opened', exact: true })
const apiResponse = (page: Page, method: string, path: RegExp) =>
  page.waitForResponse((response) => response.request().method() === method && path.test(new URL(response.url()).pathname))

test.beforeAll(async () => {
  test.setTimeout(180_000)
  journal.write('stage', 'start', `base ${baseURL}`)
  ;[owner, member, member2, outsider, admin] = await Promise.all([
    stage.enter(people.owner, engineFor('owner', 'chromium')),
    stage.enter(people.member, engineFor('member', 'firefox')),
    stage.enter(people.member2, engineFor('member2', 'webkit')),
    stage.enter(people.outsider, engineFor('outsider', 'webkit')),
    stage.enter(people.admin, engineFor('admin', 'chromium')),
  ])
  for (const actor of stage.actors) {
    const me = await actor.json<{ id: string }>('GET', '/v1/me')
    ids[actor.person.key] = me.id
    journal.write(actor.tag, 'account', `${actor.person.email} (${actor.person.role}) id ${me.id}`)
  }
  const workspaces = await owner.json<Array<{ id: string; name: string }>>('GET', '/v1/workspaces')
  workspaceId = workspaces[0].id
  workspaceName = workspaces[0].name
})

test.afterEach(async ({}, testInfo) => {
  const problems = stage.settle()
  journal.write('stage', 'test end', `${testInfo.title}: ${testInfo.status}; ${problems.length} unexpected browser problems`)
  expect(problems, 'browser problems (console, page errors, failed or refused requests, socket errors)').toEqual([])
})

test.afterAll(async () => {
  await stage.close()
})

test('sessions are separate: each context is its own person', async () => {
  const cookies = await Promise.all(stage.actors.map(async (actor) => (await actor.context.cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join(';')))
  expect(new Set(cookies).size, 'every context holds its own session cookie').toBe(stage.actors.length)
  for (const actor of stage.actors) {
    await expect(actor.page.getByRole('button', { name: actor.person.name, exact: true })).toBeVisible()
    for (const other of stage.actors.filter((item) => item !== actor)) {
      await expect(actor.page.getByRole('button', { name: other.person.name, exact: true })).toHaveCount(0)
    }
  }
})

test('a Project and its channels made by the owner show up only for the people in them', async () => {
  const projectName = `MU Board ${stamp}`
  await owner.act('create the Project in the New project dialog', async () => {
    await owner.page.goto(w('/projects'))
    await sidebar(owner.page).getByRole('button', { name: '+ New project' }).click()
    const dialog = owner.page.getByRole('dialog', { name: 'New project' })
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(projectName)
    await expect(dialog.getByRole('button', { name: 'Create project' })).toBeEnabled()
    await dialog.getByRole('button', { name: 'Create project' }).click()
    await expect(owner.page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/)
    projectId = owner.page.url().split('/projects/')[1]
  })

  // Before anyone is let in, the others look for it at the same time. Project names are a workspace directory (by
  // design, since v0.1.0): the Project is listed as "Join needed" and its content is closed.
  await together(
    ...[member, member2].map((actor) => () => actor.act('look for the Project before being let in', async () => {
      // Since v0.3.0 the Projects page opens on "My projects"; a Project the person is not in is under All projects.
      await actor.page.goto(w('/projects?browse=all'))
      await expect(projectCard(actor.page, projectName)).toContainText('Join needed')
      await actor.page.goto(projectUrl('/work'))
      await expect(actor.page.getByText('You are not part of this project.')).toBeVisible()
    })),
  )

  await owner.act('give MU Member and MU Member Two the Editor role in Project settings', async () => {
    await owner.page.goto(projectUrl('/settings'))
    const permissions = owner.page.getByRole('region', { name: 'Permissions' })
    for (const person of [people.member, people.member2]) {
      await permissions.getByRole('combobox', { name: 'Role', exact: true }).selectOption({ label: 'Editor' })
      await permissions.getByRole('textbox', { name: 'Add a person' }).fill(person.name)
      const [saved] = await Promise.all([
        apiResponse(owner.page, 'PUT', /\/grants\//),
        permissions.getByRole('listitem').getByRole('button', { name: person.name, exact: true }).click(),
      ])
      expect(saved.status()).toBe(204)
      await expect(permissions.getByRole('combobox', { name: `${person.name}: Role` })).toHaveValue('EDITOR')
    }
  })

  for (const [channel, visibility] of [[room, 'Project members'], [secret, 'Private']] as const) {
    await owner.act(`create the ${visibility} channel ${channel.name}`, async () => {
      await owner.page.goto(projectUrl())
      await sidebar(owner.page).getByRole('button', { name: 'Create channel' }).click()
      const dialog = owner.page.getByRole('dialog', { name: 'New channel' })
      await dialog.getByRole('textbox', { name: 'Channel name' }).fill(channel.name)
      await dialog.getByRole('combobox').selectOption({ label: visibility })
      await dialog.getByRole('button', { name: 'Create channel' }).click()
      await expect(owner.page.getByRole('heading', { name: `# ${channel.name}`, level: 1 })).toBeVisible()
      channel.id = owner.page.url().split('/chat/')[1]
    })
  }

  await owner.act('add MU Member to the private channel', async () => {
    await owner.page.goto(projectUrl(`/chat/${secret.id}?settings=1`))
    await owner.page.getByRole('dialog', { name: 'Channel settings' }).getByRole('button', { name: 'Add people' }).click()
    const dialog = owner.page.getByRole('dialog', { name: 'Add people to this channel' })
    await dialog.getByRole('textbox', { name: 'Find people to add' }).fill(people.member.name)
    const [added] = await Promise.all([
      apiResponse(owner.page, 'PUT', /\/channels\/.*\/members\//),
      dialog.getByRole('button', { name: people.member.name, exact: true }).click(),
    ])
    expect(added.status()).toBeLessThan(300)
    await expect(dialog.getByRole('list', { name: 'Members' })).toContainText(people.member.name)
    await dialog.getByRole('button', { name: 'Close' }).click()
  })

  // Everyone looks again at the same moment, after a navigation.
  await together(
    () => member.act('see the Project and both channels', async () => {
      await member.page.goto(w('/projects?browse=all'))
      await expect(projectCard(member.page, projectName)).toContainText('Taking part')
      await projectCard(member.page, projectName).click()
      await expect(member.page.getByRole('heading', { name: projectName, level: 1 })).toBeVisible()
      // The Project's Chat section is open until the person folds it (PFI-155).
      await expect(sidebar(member.page).getByRole('link', { name: `# ${room.name}` })).toBeVisible()
      await expect(sidebar(member.page).getByRole('link', { name: `# ${secret.name}` })).toBeVisible()
    }),
    () => member2.act('see the Project and only the Project-members channel', async () => {
      await member2.page.goto(w('/projects?browse=all'))
      await expect(projectCard(member2.page, projectName)).toContainText('Taking part')
      await projectCard(member2.page, projectName).click()
      await expect(member2.page.getByRole('heading', { name: projectName, level: 1 })).toBeVisible()
      await expect(sidebar(member2.page).getByRole('link', { name: `# ${room.name}` })).toBeVisible()
      await expect(sidebar(member2.page).getByRole('link', { name: `# ${secret.name}` })).toHaveCount(0)
    }),
    ...[outsider, admin].map((actor) => () => actor.act('find the Project closed (not taking part)', async () => {
      // Since v0.3.0 the Projects page opens on "My projects"; a Project the person is not in is under All projects.
      await actor.page.goto(w('/projects?browse=all'))
      await expect(projectCard(actor.page, projectName)).toContainText('Join needed')
      await actor.page.goto(projectUrl('/chat'))
      await expect(actor.page.getByText('You are not part of this project.')).toBeVisible()
      await expect(sidebar(actor.page).getByRole('link', { name: `# ${room.name}` })).toHaveCount(0)
    })),
  )
})

test('people without access are refused, by the screens and by the API', async () => {
  // This check is also run on its own while investigating an access failure. Keep its fixtures local instead of
  // borrowing projectId/room/secret from the preceding test, which is skipped by Playwright's -g filter.
  const tag = randomUUID().slice(0, 7)
  const project = await owner.json<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU denied access ${tag}`, ticketPrefix: `D${tag.toUpperCase()}`, teamIds: [],
  })
  expect((await owner.api('PUT', `/v1/projects/${project.id}/grants/${ids.member2}`, { role: 'EDITOR' })).status()).toBe(204)
  const isolatedRoom = await owner.json<{ id: string; conversationId?: string }>('POST', `/v1/workspaces/${workspaceId}/channels`, {
    name: `mu-denied-public-${tag}`, visibility: 'PUBLIC', projectId: project.id,
  })
  const isolatedSecret = await owner.json<{ id: string; conversationId?: string }>('POST', `/v1/workspaces/${workspaceId}/channels`, {
    name: `mu-denied-private-${tag}`, visibility: 'PRIVATE', projectId: project.id,
  })
  const roomId = isolatedRoom.conversationId ?? isolatedRoom.id
  const secretId = isolatedSecret.conversationId ?? isolatedSecret.id
  const deniedProjectUrl = (path = '') => w(`/projects/${project.id}${path}`)

  for (const actor of [member2, outsider, admin]) actor.allow(/^40[34] /)
  await together(
    () => member2.act('open the private channel by its address', async () => {
      await member2.page.goto(deniedProjectUrl(`/chat/${secretId}`))
      await expect(notFound(member2.page)).toBeVisible()
      await expect(member2.page.getByRole('textbox', { name: 'Write a message' })).toHaveCount(0)
    }),
    () => outsider.act('open the Project and its channel by address', async () => {
      await outsider.page.goto(deniedProjectUrl('/work'))
      await expect(outsider.page.getByText('You are not part of this project.')).toBeVisible()
      await outsider.page.goto(w(`/c/${roomId}`))
      await expect(notFound(outsider.page)).toBeVisible()
    }),
    () => admin.act('open the private channel by address', async () => {
      await admin.page.goto(w(`/c/${secretId}`))
      // An administrator can reach controls without joining; it must still have no message rows or composer.
      await expect(admin.page.getByRole('textbox', { name: 'Write a message' })).toHaveCount(0)
      await expect(admin.page.locator('.message-row')).toHaveCount(0)
    }),
  )
  const refused = async (actor: Actor, method: string, path: string, body?: unknown) => {
    const response = await actor.api(method, path, body)
    expect([403, 404], `${actor.tag} ${method} ${path} -> ${response.status()}`).toContain(response.status())
  }
  await refused(member2, 'GET', `/v1/conversations/${secretId}/messages`)
  await refused(member2, 'POST', `/v1/conversations/${secretId}/messages`, { bodyMd: 'should be refused', threadRootId: null, replyToId: null })
  await refused(outsider, 'GET', `/v1/projects/${project.id}/board`)
  await refused(outsider, 'GET', `/v1/conversations/${roomId}/messages`)
  await refused(admin, 'GET', `/v1/conversations/${secretId}/messages`)
  await refused(member2, 'PUT', `/v1/projects/${project.id}/grants/${ids.outsider}`, { role: 'ADMIN' })
  await refused(member, 'PUT', `/v1/channels/${secretId}/members/${ids.member2}`, {})
  await refused(member, 'POST', `/v1/workspaces/${workspaceId}/invitations`, { email: `mu-x-${stamp}@example.test`, role: 'MEMBER' })
})

test('the first user.ready catches a membership change made after the initial reads', async ({ browser }) => {
  const tag = randomUUID().slice(0, 7)
  const raceProject = await owner.json<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU ready race ${tag}`,
    ticketPrefix: `R${tag.toUpperCase()}`,
    teamIds: [],
  })
  const membership = await owner.api('PUT', `/v1/projects/${raceProject.id}/grants/${ids.member2}`, { role: 'EDITOR' })
  expect(membership.status()).toBe(204)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let sawConnection!: () => void
  const connected = new Promise<void>((resolve) => { sawConnection = resolve })
  let sawReady!: () => void
  const ready = new Promise<void>((resolve) => { sawReady = resolve })
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block', viewport: { width: 1360, height: 900 } })
  const page = await context.newPage()
  const initialSpace = new Promise<Response>((resolve) => {
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname
      if (response.request().method() === 'GET' && path === `/v1/workspaces/${workspaceId}/space`) resolve(response)
    })
  })
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname
    if (path.endsWith(`/workspaces/${workspaceId}/space`)) journal.write('member2@chromium', 'space response', `${response.status()} ${response.request().method()} ${path}`)
  })
  page.on('websocket', (socket) => {
    if (!socket.url().includes('/v1/ws/user')) return
    journal.write('member2@chromium', 'user socket', 'opened')
    socket.on('framereceived', (frame) => {
      if (String(frame.payload).includes('"user.ready"')) {
        journal.write('member2@chromium', 'user.ready', 'received')
        sawReady()
      }
    })
  })
  await page.routeWebSocket(/\/v1\/ws\/user/, async (route) => {
    sawConnection()
    journal.write('member2@chromium', 'user socket gate', 'holding first connection before server ready')
    await gate
    route.connectToServer()
  })
  try {
    await page.goto(`${baseURL}/login`)
    await page.getByLabel('Email').fill(people.member2.email)
    await page.getByLabel('Password').fill(passwordFor(people.member2.email))
    await page.getByRole('button', { name: 'Log in' }).click()
    await expect(page).not.toHaveURL(/\/login/)
    await connected

    await page.goto(w('/projects?browse=all'))
    await expect(await initialSpace).toBeTruthy()
    await expect(projectCard(page, `MU ready race ${tag}`)).toContainText('Taking part')

    const removed = await owner.api('DELETE', `/v1/projects/${raceProject.id}/grants/${ids.member2}`)
    expect(removed.status()).toBe(204)

    // Register before releasing so this distinguishes a real first-ready catch-up from a later focus/poll refresh.
    const refreshedSpace = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === `/v1/workspaces/${workspaceId}/space`, { timeout: 10_000 })
    release()
    await ready
    const refresh = await refreshedSpace
    expect(refresh.status()).toBe(200)
    await expect(projectCard(page, `MU ready race ${tag}`)).toContainText('Join needed')

    const refused = await page.request.get(`${baseURL}/v1/projects/${raceProject.id}/board`)
    expect([403, 404]).toContain(refused.status())
    journal.write('stage', 'first user.ready race', `space refreshed ${refresh.status()}; after revocation Board read ${refused.status()}`)
  } finally {
    release()
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined)
    await context.close()
  }
})

/** The message texts of a conversation as the page shows them, in order. */
async function shownMessages(page: Page, prefix: string): Promise<string[]> {
  const texts = await page.getByRole('article').allInnerTexts()
  return texts.flatMap((text) => text.split('\n')).filter((line) => line.startsWith(prefix))
}

async function send(actor: Actor, text: string): Promise<Response> {
  const box = actor.page.getByRole('textbox', { name: 'Write a message' })
  await box.click()
  await actor.page.keyboard.type(text)
  const posted = apiResponse(actor.page, 'POST', /\/messages$/)
  await actor.page.getByRole('button', { name: 'Send' }).click()
  return posted
}

test('chat: two people send at the same moment, three browsers show both once and in the same order', async () => {
  const prefix = `race-${stamp}`
  for (const actor of [owner, member, member2]) {
    await actor.act(`open # ${room.name}`, async () => {
      await actor.page.goto(projectUrl(`/chat/${room.id}`))
      await expect(actor.page.getByRole('heading', { name: `# ${room.name}`, level: 1 })).toBeVisible()
    })
  }
  // Both write first, then both press Send in the same tick.
  const typeOnly = async (actor: Actor, text: string) => {
    await actor.page.getByRole('textbox', { name: 'Write a message' }).click()
    await actor.page.keyboard.type(text)
  }
  await typeOnly(owner, `${prefix} from owner`)
  await typeOnly(member, `${prefix} from member`)
  const [ownerPost, memberPost] = await together(
    () => owner.act('press Send', async () => {
      const posted = apiResponse(owner.page, 'POST', /\/messages$/)
      await owner.page.getByRole('button', { name: 'Send' }).click()
      return posted
    }),
    () => member.act('press Send', async () => {
      const posted = apiResponse(member.page, 'POST', /\/messages$/)
      await member.page.getByRole('button', { name: 'Send' }).click()
      return posted
    }),
  )
  expect(ownerPost.status()).toBeLessThan(300)
  expect(memberPost.status()).toBeLessThan(300)
  // A third message from the WebKit person while the others only watch: it must arrive live.
  expect((await send(member2, `${prefix} from member2`)).status()).toBeLessThan(300)

  const expected = [`${prefix} from owner`, `${prefix} from member`, `${prefix} from member2`]
  const orders: string[][] = []
  for (const actor of [owner, member, member2]) {
    await actor.act('see all three messages live, once each', async () => {
      await expect.poll(async () => (await shownMessages(actor.page, prefix)).sort()).toEqual([...expected].sort())
      orders.push(await shownMessages(actor.page, prefix))
    })
  }
  journal.write('stage', 'chat order', JSON.stringify(orders))
  expect(orders[1], 'Firefox shows the same order as Chromium').toEqual(orders[0])
  expect(orders[2], 'WebKit shows the same order as Chromium').toEqual(orders[0])
  // The order on screen is the server's order (stream sequence).
  const server = await owner.json<Array<{ streamSeq: number; bodyMd: string }>>('GET', `/v1/conversations/${room.id}/messages`)
  const serverOrder = [...server].sort((a, b) => a.streamSeq - b.streamSeq)
    .map((item) => item.bodyMd.match(new RegExp(`${prefix} from \\w+`))?.[0])
    .filter((text): text is string => Boolean(text))
  journal.write('stage', 'server order', JSON.stringify(serverOrder))
  expect(orders[0], 'the screens show the server order').toEqual(serverOrder)
})


const ticketPanel = (page: Page) => page.getByRole('complementary', { name: 'Ticket detail' })
/** Opens a ticket and waits until the page's Project socket is subscribed, so later changes reach it live. */
const openTicket = (actor: Actor, ticketId: string) => actor.act(`open ticket ${ticketId}`, async () => {
  const ready = projectSocketReady(actor.page)
  await actor.page.goto(projectUrl(`/work?panel=ticket:${ticketId}`))
  await expect(ticketPanel(actor.page).getByRole('textbox', { name: 'Title' })).toBeVisible()
  await ready
})
type Ticket = { id: string; key: string; title: string; revisionNo: number; statusId: string; priority?: string | null; descriptionMd?: string; archivedAt?: string | null }

/** Whether a condition shows up on its own (a live update) within a short time; the answer is logged, not asserted. */
async function showsLive(actor: Actor, what: string, check: () => Promise<void>): Promise<boolean> {
  try {
    await check()
    journal.write(actor.tag, 'live', `${what}: shown without reload`)
    return true
  } catch {
    journal.write(actor.tag, 'live', `${what}: NOT shown without reload`)
    return false
  }
}

test('ticket: two people change different fields of one ticket at the same moment; nothing is lost', async () => {
  const ticket = await owner.json<Ticket>('POST', `/v1/projects/${projectId}/tickets`, { title: `MU race ${stamp}` })
  await Promise.all([openTicket(owner, ticket.id), openTicket(member, ticket.id), openTicket(member2, ticket.id)])
  // A refused stale write is the expected protection; its 409 is logged as expected.
  for (const actor of [owner, member]) actor.allow(/^409 /)

  const [stateWrite, priorityWrite] = await together(
    () => owner.act('set State to In Progress', async () => {
      const written = owner.page.waitForResponse((response) => response.request().method() !== 'GET' && response.url().includes(`/tickets/${ticket.id}`))
      await ticketPanel(owner.page).getByRole('button', { name: /^State: / }).click()
      await ticketPanel(owner.page).locator('.state-choices').getByRole('button', { name: 'In Progress', exact: true }).click()
      return written
    }),
    () => member.act('set Priority to High', async () => {
      const written = member.page.waitForResponse((response) => response.request().method() !== 'GET' && response.url().includes(`/tickets/${ticket.id}`))
      await ticketPanel(member.page).getByRole('combobox', { name: 'Priority' }).selectOption({ label: 'High' })
      return written
    }),
  )
  journal.write('stage', 'field race', `state ${stateWrite.status()} ${stateWrite.url()}; priority ${priorityWrite.status()} ${priorityWrite.url()}`)

  // A write refused as stale must say so. A field edit keeps the input and offers "Re-apply on latest"; a State
  // change is a command: the screen says the ticket changed first, shows the latest State, and the person does it again.
  if (priorityWrite.status() === 409) {
    await member.act('see the field conflict and re-apply on the latest', async () => {
      await expect(member.page.getByText('Someone else changed this ticket first')).toBeVisible()
      await member.page.getByRole('button', { name: 'Re-apply on latest' }).click()
      await expect(member.page.getByText('Someone else changed this ticket first')).toHaveCount(0)
    })
  }
  if (stateWrite.status() === 409) {
    await owner.act('see the State change refused, then set it again', async () => {
      const panel = ticketPanel(owner.page)
      await expect(owner.page.getByText('Someone changed this ticket first. The board was reloaded.')).toBeVisible()
      await expect.poll(() => panel.getByRole('button', { name: /^State: / }).getAttribute('aria-label').then((name) => name?.replace(/^State: /, ''))).toBe('Todo')
      const again = owner.page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/tickets/${ticket.id}/commands/change-status`))
      await panel.getByRole('button', { name: /^State: / }).click()
      await panel.locator('.state-choices').getByRole('button', { name: 'In Progress', exact: true }).click()
      expect((await again).status()).toBeLessThan(300)
    })
  }
  await expect.poll(async () => {
    const latest = await owner.json<Ticket & { priority: string }>('GET', `/v1/tickets/${ticket.id}`)
    return latest.priority
  }).toBe('HIGH')
  for (const actor of [owner, member, member2]) {
    const panel = ticketPanel(actor.page)
    const live = await showsLive(actor, 'State In Progress and Priority High', async () => {
      await expect(panel.getByRole('button', { name: /^State: / })).toBeVisible({ timeout: 1 })
      await expect.poll(async () => [
        await panel.getByRole('button', { name: /^State: / }).getAttribute('aria-label').then((name) => name?.replace(/^State: /, '')),
        await panel.getByRole('combobox', { name: 'Priority' }).evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.text),
      ], { timeout: 8_000 }).toEqual(['In Progress', 'High'])
    })
    if (!live) {
      await actor.page.reload()
      await expect(panel.getByRole('combobox', { name: 'Priority' })).toBeVisible()
    }
    await actor.act('show both changes', async () => {
      await expect.poll(async () => [
        await panel.getByRole('button', { name: /^State: / }).getAttribute('aria-label').then((name) => name?.replace(/^State: /, '')),
        await panel.getByRole('combobox', { name: 'Priority' }).evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.text),
      ]).toEqual(['In Progress', 'High'])
    })
  }
})

test('ticket: two people rename one ticket at the same moment; one wins, the other is told, all agree', async () => {
  const ticket = await owner.json<Ticket>('POST', `/v1/projects/${projectId}/tickets`, { title: `MU title ${stamp}` })
  await Promise.all([openTicket(owner, ticket.id), openTicket(member, ticket.id), openTicket(member2, ticket.id)])
  for (const actor of [owner, member]) actor.allow(/^409 /)
  const titles = { owner: `Owner title ${stamp}`, member: `Member title ${stamp}` }
  await ticketPanel(owner.page).getByRole('textbox', { name: 'Title' }).fill(titles.owner)
  await ticketPanel(member.page).getByRole('textbox', { name: 'Title' }).fill(titles.member)
  const [ownerWrite, memberWrite] = await together(
    () => owner.act('press Enter in Title', async () => {
      const written = owner.page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/tickets/${ticket.id}`))
      await ticketPanel(owner.page).getByRole('textbox', { name: 'Title' }).press('Enter')
      return written
    }),
    () => member.act('press Enter in Title', async () => {
      const written = member.page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/tickets/${ticket.id}`))
      await ticketPanel(member.page).getByRole('textbox', { name: 'Title' }).press('Enter')
      return written
    }),
  )
  const statuses = [ownerWrite.status(), memberWrite.status()]
  journal.write('stage', 'title race', `owner ${statuses[0]}, member ${statuses[1]}`)
  expect(statuses.filter((status) => status < 300), 'exactly one rename is saved').toHaveLength(1)
  expect(statuses.filter((status) => status === 409), 'the other is refused as stale').toHaveLength(1)
  const winner = statuses[0] < 300 ? 'owner' : 'member'
  const loser = winner === 'owner' ? member : owner
  await loser.act('see the conflict with both values and keep the latest', async () => {
    await expect(loser.page.getByText('Someone else changed this ticket first')).toBeVisible()
    await expect(loser.page.getByText(titles[winner]).first()).toBeVisible()
    // Discarding asks first and says what goes (M63).
    await loser.page.getByRole('button', { name: 'Discard mine…' }).click()
    await loser.page.getByRole('button', { name: 'Discard my changes and load the latest' }).click()
    await expect(ticketPanel(loser.page).getByRole('textbox', { name: 'Title' })).toHaveValue(titles[winner])
  })
  const saved = await owner.json<Ticket>('GET', `/v1/tickets/${ticket.id}`)
  expect(saved.title).toBe(titles[winner])
  for (const actor of [owner, member, member2]) {
    const title = ticketPanel(actor.page).getByRole('textbox', { name: 'Title' })
    const live = await showsLive(actor, `title "${titles[winner]}"`, () => expect(title).toHaveValue(titles[winner], { timeout: 8_000 }))
    if (!live) {
      await actor.page.reload()
      await expect(title).toHaveValue(titles[winner])
    }
  }
})

// Finding MU-1 (since v0.1.0, fixed in v0.2.1): a change committed after a page read its open Ticket but before its
// Project socket said `project.ready` was not shown in that open Ticket panel (the Board beside it was read again on
// `project.ready`, the open Tickets were not). The socket is held back to make the gap certain instead of relying on
// timing.
test('an open ticket catches up with a change made while its Project socket was connecting', async () => {
  const ticket = await owner.json<Ticket>('POST', `/v1/projects/${projectId}/tickets`, { title: `MU gap before ${stamp}` })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await member2.page.routeWebSocket(/\/v1\/ws\/projects\//, async (route) => {
    await held
    route.connectToServer()
  })
  try {
    await member2.act('open the ticket while the Project socket is held back', async () => {
      await member2.page.goto(projectUrl(`/work?panel=ticket:${ticket.id}`))
      await expect(ticketPanel(member2.page).getByRole('textbox', { name: 'Title' })).toHaveValue(`MU gap before ${stamp}`)
    })
    await owner.json('PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, title: `MU gap after ${stamp}` })
    const ready = projectSocketReady(member2.page)
    release()
    await ready
    await member2.act('see the Board card and the open panel agree', async () => {
      await expect(member2.page.getByRole('button', { name: `Open ${ticket.key}` })).toContainText(`MU gap after ${stamp}`)
      await expect(ticketPanel(member2.page).getByRole('textbox', { name: 'Title' })).toHaveValue(`MU gap after ${stamp}`, { timeout: 8_000 })
    })
  } finally {
    release()
    await member2.page.unrouteAll({ behavior: 'ignoreErrors' })
  }
})

test('ticket: archived by the Project admin while others have it open and one is writing a comment', async () => {
  // Archiving is for Project admins (editors get no Archive button), so the owner archives; member writes a comment in
  // the open panel and member2 watches the Board.
  const ticket = await owner.json<Ticket>('POST', `/v1/projects/${projectId}/tickets`, { title: `MU archive ${stamp}` })
  await member2.act('open the Board', async () => {
    const ready = projectSocketReady(member2.page)
    await member2.page.goto(projectUrl('/work'))
    await expect(member2.page.getByRole('button', { name: `Open ${ticket.key}` })).toBeVisible()
    await ready
  })
  await Promise.all([openTicket(owner, ticket.id), openTicket(member, ticket.id)])
  await expect(ticketPanel(member.page).getByRole('button', { name: 'Archive', exact: true }), 'an editor is not offered Archive').toHaveCount(0)
  const comment = `comment while archiving ${stamp}`
  await ticketPanel(member.page).getByRole('textbox', { name: 'Write a comment' }).fill(comment)
  member.allow(/^4\d\d /)
  await pressInTicketFooter(ticketPanel(owner.page).getByRole('button', { name: 'Archive', exact: true }))
  const confirm = owner.page.getByRole('dialog').filter({ has: owner.page.getByRole('button', { name: 'Archive', exact: true }) }).last()
  await expect(confirm).toBeVisible()
  const [archived, commented] = await together(
    () => owner.act('confirm Archive', async () => {
      const done = owner.page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/tickets/${ticket.id}/commands/archive`))
      await confirm.getByRole('button', { name: 'Archive', exact: true }).click()
      return done
    }),
    () => member.act('press Comment', async () => {
      const done = member.page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/tickets/${ticket.id}/comments`))
      await ticketPanel(member.page).getByRole('button', { name: 'Comment', exact: true }).click()
      return done
    }),
  )
  journal.write('stage', 'archive race', `archive ${archived.status()}, comment ${commented.status()}`)
  expect(archived.status()).toBeLessThan(300)
  const comments = await owner.json<unknown>('GET', `/v1/tickets/${ticket.id}/comments`)
  const commentSaved = JSON.stringify(comments).includes(comment)
  expect(commentSaved, 'the comment is saved exactly when the server said so').toBe(commented.status() < 300)
  if (commented.status() >= 300) {
    await member.act('see that the comment was not saved', async () => {
      const notice = member.page.getByRole('alert').or(member.page.getByRole('status')).filter({ hasText: /\S/ })
      await expect(notice.first()).toBeVisible()
      journal.write(member.tag, 'shown', `after the refused comment: ${JSON.stringify(await notice.allInnerTexts())}`)
    })
  }
  const live = await showsLive(member, 'the open panel turns read-only (archived banner)', () => expect(ticketPanel(member.page).getByRole('note')).toBeVisible({ timeout: 8_000 }))
  if (!live) {
    await member.page.reload()
    await expect(ticketPanel(member.page).getByRole('note')).toBeVisible()
  }
  await expect(ticketPanel(member.page).getByRole('textbox', { name: 'Write a comment' }), 'an archived ticket takes no new comment').toHaveCount(0)
  const card = member2.page.getByRole('button', { name: `Open ${ticket.key}` })
  const gone = await showsLive(member2, 'archived ticket leaves the Board', () => expect(card).toHaveCount(0, { timeout: 8_000 }))
  if (!gone) {
    await member2.page.reload()
    await expect(card).toHaveCount(0)
  }
  const latest = await owner.json<Ticket>('GET', `/v1/tickets/${ticket.id}`)
  expect(latest.archivedAt).toBeTruthy()
})

async function editDescription(actor: Actor, text: string) {
  const panel = ticketPanel(actor.page)
  await panel.getByRole('button', { name: 'Edit description' }).click()
  const editor = panel.locator('.description-edit textarea').first()
  await editor.click()
  await actor.page.keyboard.type(text)
}

test('ticket description: two people save their edits at the same moment; the later save is refused, not merged away', async () => {
  const ticket = await owner.json<Ticket>('POST', `/v1/projects/${projectId}/tickets`, { title: `MU description ${stamp}` })
  await Promise.all([openTicket(owner, ticket.id), openTicket(member, ticket.id), openTicket(member2, ticket.id)])
  for (const actor of [owner, member]) actor.allow(/^409 /)
  const texts = { owner: `owner wrote this ${stamp}`, member: `member wrote this ${stamp}` }
  await editDescription(owner, texts.owner)
  await editDescription(member, texts.member)
  const save = (actor: Actor) => actor.act('press Save under the description', async () => {
    const done = actor.page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/tickets/${ticket.id}`))
    await ticketPanel(actor.page).getByRole('button', { name: 'Save', exact: true }).click()
    return done
  })
  const [ownerSave, memberSave] = await together(() => save(owner), () => save(member))
  const statuses = [ownerSave.status(), memberSave.status()]
  journal.write('stage', 'description race', `owner ${statuses[0]}, member ${statuses[1]}`)
  expect(statuses.filter((status) => status < 300)).toHaveLength(1)
  expect(statuses.filter((status) => status === 409)).toHaveLength(1)
  const winner = statuses[0] < 300 ? 'owner' : 'member'
  const loserName = winner === 'owner' ? 'member' : 'owner'
  const loser = winner === 'owner' ? member : owner
  const saved = JSON.stringify((await owner.json<Ticket>('GET', `/v1/tickets/${ticket.id}`)).descriptionMd)
  expect(saved).toContain(texts[winner])
  expect(saved).not.toContain(texts[loserName])
  await loser.act('be told the save was refused and still have the draft', async () => {
    await expect(loser.page.getByText(/A newer change was saved first|Someone else changed this ticket first/).first()).toBeVisible()
    await expect(ticketPanel(loser.page).locator('.description-edit textarea').first()).toHaveValue(texts[loserName])
  })
  const viewer = ticketPanel(member2.page)
  const live = await showsLive(member2, 'the saved description', () => expect(viewer.getByText(texts[winner])).toBeVisible({ timeout: 8_000 }))
  if (!live) {
    await member2.page.reload()
    await expect(viewer.getByText(texts[winner])).toBeVisible()
  }
})

test('document: two people save the same page at the same moment while a third reads it', async () => {
  const doc = await owner.json<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/docs`, { title: `MU page ${stamp}`, visibility: 'WORKSPACE' })
  const open = (actor: Actor) => actor.act('open the page', async () => {
    await actor.page.goto(w(`/docs?doc=${doc.id}`))
    await expect(actor.page.getByRole('button', { name: 'Edit' })).toBeVisible()
  })
  await Promise.all([open(owner), open(member), open(member2)])
  for (const actor of [owner, member]) actor.allow(/^409 /)
  const texts = { owner: `owner page text ${stamp}`, member: `member page text ${stamp}` }
  for (const [actor, text] of [[owner, texts.owner], [member, texts.member]] as const) {
    await actor.act('start editing and type', async () => {
      await actor.page.getByRole('button', { name: 'Edit' }).click()
      await actor.page.locator('[data-doc-editor] textarea.md-textarea').click()
      await actor.page.keyboard.type(text)
      await expect(actor.page.getByRole('status').filter({ hasText: 'Unsaved changes' })).toBeVisible()
    })
  }
  const save = (actor: Actor) => actor.act('press Save', async () => {
    const done = actor.page.waitForResponse((r) => ['PUT', 'PATCH', 'POST'].includes(r.request().method()) && r.url().includes(`/docs/${doc.id}`))
    await actor.page.getByRole('button', { name: 'Save' }).click()
    return done
  })
  const [ownerSave, memberSave] = await together(() => save(owner), () => save(member))
  const statuses = [ownerSave.status(), memberSave.status()]
  journal.write('stage', 'document race', `owner ${statuses[0]} ${ownerSave.url()}, member ${statuses[1]} ${memberSave.url()}`)
  expect(statuses.filter((status) => status < 300)).toHaveLength(1)
  expect(statuses.filter((status) => status === 409)).toHaveLength(1)
  const winner = statuses[0] < 300 ? 'owner' : 'member'
  const loserName = winner === 'owner' ? 'member' : 'owner'
  const loser = winner === 'owner' ? member : owner
  const { contentMd } = await owner.json<{ contentMd: string }>('GET', `/v1/docs/${doc.id}`)
  expect(contentMd).toContain(texts[winner])
  expect(contentMd).not.toContain(texts[loserName])
  await loser.act('be told the save was refused, draft kept', async () => {
    const panel = loser.page.getByRole('region', { name: 'Someone else saved this page first' })
    await expect(panel).toBeVisible()
    await expect(loser.page.locator('[data-doc-editor] textarea.md-textarea')).toHaveValue(texts[loserName])
    // M51: re-applying keeps both people's text in the editor (where both wrote, marked to settle).
    await panel.getByRole('button', { name: 'Re-apply on top of latest' }).click()
    const merged = loser.page.locator('[data-doc-editor] textarea.md-textarea')
    await expect(merged).toHaveValue(new RegExp(texts[loserName]))
    await expect(merged).toHaveValue(new RegExp(texts[winner]))
  })
  const reader = member2.page
  const live = await showsLive(member2, 'the saved page text', () => expect(reader.getByText(texts[winner])).toBeVisible({ timeout: 8_000 }))
  if (!live) {
    await reader.reload()
    await expect(reader.getByText(texts[winner])).toBeVisible()
  }
})

test('a remote Doc save retracts the empty-row offer without dropping the editing session’s row', async () => {
  const table = '# Notes\n\nIntro\n\n| Area | State |\n| --- | --- |\n| Docs | Checked |'
  const emptyRow = '|  |  |'
  const doc = await owner.json<{ id: string; revisionNo: number }>('POST', `/v1/workspaces/${workspaceId}/docs`, {
    title: `MU table race ${stamp}`,
    visibility: 'WORKSPACE',
    contentMd: table,
  })
  const address = w(`/docs?doc=${doc.id}`)
  await Promise.all([owner.page.goto(address), member.page.goto(address)])
  const ownerEditor = owner.page.locator('[data-doc-editor] textarea.md-textarea')
  const memberEditor = member.page.locator('[data-doc-editor] textarea.md-textarea')
  await owner.page.getByRole('button', { name: 'Edit', exact: true }).click()
  await ownerEditor.click()
  await ownerEditor.evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(el.value.length - 2, el.value.length - 2) })
  await ownerEditor.press('Tab')
  const ownerDraft = `${table}\n${emptyRow}`
  await expect(ownerEditor).toHaveValue(ownerDraft)
  const ownerOffer = owner.page.getByRole('group', { name: 'The row you just added at the end of the table is empty.' })
  await expect(ownerOffer).toBeVisible()

  await member.page.getByRole('button', { name: 'Edit', exact: true }).click()
  const memberDraft = table.replace('Intro', 'Reviewed intro')
  await memberEditor.fill(memberDraft)
  const memberSave = apiResponse(member.page, 'PUT', new RegExp(`/docs/${doc.id}/content$`))
  await member.page.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await memberSave).status()).toBe(200)

  owner.allow(/^409 /)
  const staleSave = apiResponse(owner.page, 'PUT', new RegExp(`/docs/${doc.id}/content$`))
  await owner.page.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await staleSave).status()).toBe(409)
  const conflict = owner.page.getByRole('region', { name: 'Someone else saved this page first' })
  await expect(conflict).toBeVisible()
  await expect(ownerEditor).toHaveValue(ownerDraft)
  // An unconfirmed row created against the stale base must not remain a destructive suggestion.
  await expect(ownerOffer).toHaveCount(0)

  await conflict.getByRole('button', { name: 'Re-apply on top of latest' }).click()
  const merged = `${memberDraft}\n${emptyRow}`
  await expect(ownerEditor).toHaveValue(merged)
  await expect(ownerOffer).toHaveCount(0)
  const saveAgain = apiResponse(owner.page, 'PUT', new RegExp(`/docs/${doc.id}/content$`))
  await owner.page.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await saveAgain).status()).toBe(200)
  const stored = await owner.json<{ contentMd: string }>('GET', `/v1/docs/${doc.id}`)
  expect(stored.contentMd).toBe(merged)
  journal.write('stage', 'PFI-109 cross-session row', `revision ${doc.revisionNo}; second session save 200; stale save 409; merged save 200; original row retained`)
})

test('a Doc moved by another user shows its new location and opens there safely', async ({}, testInfo) => {
  const tag = randomUUID().slice(0, 6)
  const project = async (name: string) => owner.json<{ id: string; name: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU move ${name} ${tag}`,
    ticketPrefix: `M${name[0]}${tag.toUpperCase()}`,
    teamIds: [],
  })
  const [source, target] = await Promise.all([project('source'), project('target')])
  for (const item of [source, target]) expect((await owner.api('PUT', `/v1/projects/${item.id}/grants/${ids.member}`, { role: 'EDITOR' })).status()).toBe(204)
  const doc = await owner.json<{ id: string; title: string }>('POST', `/v1/workspaces/${workspaceId}/docs`, {
    title: `MU moved page ${tag}`,
    visibility: 'PROJECT',
    projectId: source.id,
    scopeProjectId: source.id,
    contentMd: `Move recovery ${tag}`,
  })
  const sourceUrl = w(`/projects/${source.id}/docs?doc=${doc.id}`)
  // Loading the target page replaces this actor's former Doc socket; that normal close can arrive after the navigation.
  member.allow(/CLOSE_NORMAL/)
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Doc socket did not send doc.ready')), 10_000)
    const onSocket = (socket: import('@playwright/test').WebSocket) => {
      if (!socket.url().includes(`/v1/ws/docs/${doc.id}`)) return
      socket.on('framereceived', (frame) => {
        if (String(frame.payload).includes('"doc.ready"')) {
          clearTimeout(timer)
          member.page.off('websocket', onSocket)
          resolve()
        }
      })
    }
    member.page.on('websocket', onSocket)
  })
  await Promise.all([owner.page.goto(sourceUrl), member.page.goto(sourceUrl)])
  await expect(member.page.getByRole('heading', { name: doc.title })).toBeVisible()
  await ready

  const tree = owner.page.getByRole('navigation', { name: 'Document list' })
  await tree.getByRole('link', { name: doc.title }).hover()
  await owner.page.getByRole('button', { name: `More actions: ${doc.title}` }).click()
  await owner.page.getByRole('menuitem', { name: 'Move', exact: true }).click()
  const dialog = owner.page.getByRole('dialog', { name: 'Move document' })
  await dialog.getByRole('combobox', { name: 'Project', exact: true }).selectOption(target.id)
  await dialog.getByRole('button', { name: 'Move', exact: true }).click()

  const openThere = member.page.getByRole('link', { name: 'Open in its new location' })
  await expect(member.page.getByRole('status').filter({ hasText: 'Someone moved this document while you had it open' })).toBeVisible()
  await member.page.screenshot({ path: testInfo.outputPath('pfi085-moved-doc-notice.png') })
  const targetUrl = w(`/projects/${target.id}/docs?doc=${doc.id}`)
  await expect(openThere).toHaveAttribute('href', new URL(targetUrl).pathname + new URL(targetUrl).search)
  await openThere.click()
  await expect(member.page).toHaveURL(targetUrl)
  await expect(member.page.getByRole('heading', { name: doc.title })).toBeVisible()
  expect(await owner.json<{ projectId: string; contentMd: string }>('GET', `/v1/docs/${doc.id}`)).toMatchObject({ projectId: target.id, contentMd: `Move recovery ${tag}` })
  journal.write('stage', 'PFI-085 moved Doc', `member saw notice and recovered at target project ${target.id}; source-to-target move confirmed in API`)
})

test('Doc activity appears across the same user’s sessions and stays private to that user', async () => {
  const tag = randomUUID().slice(0, 6)
  const doc = await owner.json<{ id: string; title: string }>('POST', `/v1/workspaces/${workspaceId}/docs`, {
    title: `MU recent ${tag}`,
    visibility: 'WORKSPACE',
    contentMd: `Only this test viewed ${tag}`,
  })
  const secondSession = await stage.enter({ ...people.owner, key: 'owner-tab' }, 'webkit')
  await owner.page.goto(w('/docs'))
  const continueWorking = owner.page.getByRole('region', { name: 'Continue working' })
  await expect(continueWorking.getByRole('link', { name: doc.title })).toHaveCount(0)

  await secondSession.page.goto(w(`/docs?doc=${doc.id}`))
  await expect(secondSession.page.getByRole('heading', { name: doc.title })).toBeVisible()
  const recentPath = `/v1/workspaces/${workspaceId}/docs/recent?kind=VIEWED`
  const recentIds = async (actor: Actor) => (await actor.json<{ items: Array<{ docId: string }> }>('GET', recentPath)).items.map((item) => item.docId)
  await expect.poll(() => recentIds(owner)).toContain(doc.id)
  await expect(continueWorking.getByRole('link', { name: doc.title })).toBeVisible()
  expect(await recentIds(member)).not.toContain(doc.id)
  journal.write('stage', 'PFI-078 recent activity', 'a separate WebKit session viewed the Doc; owner Chromium recent list updated; member recent list omitted it')
})

test('a draft asks before following a parent whose sharing changed in another session', async () => {
  const tag = randomUUID().slice(0, 6)
  const project = await owner.json<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU draft scope ${tag}`, ticketPrefix: `S${tag.toUpperCase()}`, teamIds: [],
  })
  const parent = await owner.json<{ id: string; title: string }>('POST', `/v1/workspaces/${workspaceId}/docs`, {
    title: `MU draft parent ${tag}`, projectId: project.id, scopeProjectId: project.id, visibility: 'PROJECT', contentMd: 'Parent content',
  })
  const titleValue = `MU kept draft ${tag}`
  const bodyValue = `Keep this private draft ${tag}`
  await owner.page.goto(w(`/projects/${project.id}/docs`))
  const tree = owner.page.getByRole('navigation', { name: 'Document list' })
  await tree.getByRole('link', { name: parent.title }).hover()
  await owner.page.getByRole('button', { name: `More actions: ${parent.title}` }).click()
  await owner.page.getByRole('menuitem', { name: 'Add subpage' }).click()
  const draftTitle = owner.page.getByRole('textbox', { name: 'Title (required)' })
  const draftBody = owner.page.locator('[data-doc-editor] textarea.md-textarea')
  await draftTitle.fill(titleValue)
  await draftBody.fill(bodyValue)
  await expect(owner.page.getByText(/This browser keeps the draft/)).toBeVisible()

  const secondSession = await stage.enter({ ...people.owner, key: 'owner-sharing-tab' }, 'webkit')
  expect((await secondSession.api('PUT', `/v1/docs/${parent.id}/visibility`, { visibility: 'WORKSPACE', scopeProjectId: null, expected: { visibility: 'PROJECT', scopeProjectId: project.id } })).status()).toBe(200)
  await owner.page.goBack()
  const card = owner.page.getByRole('region', { name: 'Draft in progress' })
  await expect(card).toContainText(titleValue)
  await card.getByRole('button', { name: 'Continue' }).click()
  const recovery = owner.page.getByRole('dialog', { name: 'The page this draft was started under is shared differently now' })
  await expect(recovery).toBeVisible()
  await owner.page.keyboard.press('Escape')
  await expect(recovery).toHaveCount(0)
  await expect(card).toContainText(titleValue)
  await card.getByRole('button', { name: 'Continue' }).click()
  await expect(recovery).toBeVisible()
  await recovery.getByRole('button', { name: 'Continue under it' }).click()
  await expect(draftTitle).toHaveValue(titleValue)
  await expect(draftBody).toHaveValue(bodyValue)
  await expect(owner.page).toHaveURL(new RegExp(`draft=1.*parent=${parent.id}`))
  journal.write('stage', 'PFI-078 shared draft context', 'same user changed parent visibility in a second WebKit session; canceling the prompt kept the draft; choosing to continue under the parent retained both fields')
})

test('a Doc audience widened before ticket creation leaves its private text and source out', async () => {
  const tag = randomUUID().slice(0, 6)
  const createProject = (suffix: string) => owner.json<{ id: string; name: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU ticket from Doc ${suffix} ${tag}`, ticketPrefix: `D${suffix[0]}${tag.toUpperCase()}`, teamIds: [],
  })
  const [source, target] = await Promise.all([createProject('source'), createProject('target')])
  const secretText = `Private selection ${tag}`
  const doc = await owner.json<{ id: string; revisionNo: number; title: string }>('POST', `/v1/workspaces/${workspaceId}/docs`, {
    title: `MU private minutes ${tag}`,
    visibility: 'PROJECT',
    projectId: source.id,
    scopeProjectId: source.id,
    contentMd: `${secretText}\n`,
  })
  await owner.page.goto(w(`/projects/${source.id}/docs?doc=${doc.id}`))
  const body = owner.page.locator('.doc-content')
  await expect(body).toContainText(secretText)
  await body.evaluate((root, text) => {
    const line = Array.from(root.querySelectorAll('p, li')).find((element) => element.textContent?.includes(text))
    if (!line) throw new Error('the private selection line was not rendered')
    const range = document.createRange()
    range.selectNodeContents(line)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, secretText)
  await owner.page.getByRole('button', { name: 'Create ticket from selection' }).click()
  const form = owner.page.locator('.create-form')
  const title = form.getByRole('textbox', { name: /^Title/ })
  await form.getByRole('combobox', { name: 'Project' }).selectOption(target.id)
  await expect(title).toHaveValue(secretText)
  const description = form.locator('.md-editor textarea')
  await expect(description).toHaveValue(new RegExp(secretText))
  await expect(form).toContainText('Taken from a Doc. Edit freely, then create.')
  expect((await member.api('GET', `/v1/docs/${doc.id}`)).status()).toBe(404)

  // The target audience now includes a second person who still cannot read the source Doc.
  expect((await owner.api('PUT', `/v1/projects/${target.id}/grants/${ids.member}`, { role: 'EDITOR' })).status()).toBe(204)
  owner.allow(/422/)
  await owner.page.getByRole('button', { name: /^Create/ }).last().click()
  await expect(form.getByText('The text from the Doc cannot go into this Project', { exact: false })).toBeVisible()
  await expect(title).toHaveValue('')
  await expect(description).toHaveValue('')
  await expect(form.getByRole('note').filter({ hasText: doc.title })).toHaveCount(0)
  const directTitle = `Manual follow-up ${tag}`
  const directText = `User-authored details ${tag}`
  await title.fill(directTitle)
  await description.fill(directText)
  await owner.page.getByRole('button', { name: /^Create/ }).last().click()
  await expect(owner.page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
  const board = await owner.json<{ columns: Array<{ tickets: Array<{ id: string; title: string }> }> }>('GET', `/v1/projects/${target.id}/board`)
  const made = board.columns.flatMap((column) => column.tickets).find((ticket) => ticket.title === directTitle)
  expect(made).toBeTruthy()
  const stored = await owner.json<{ descriptionMd: string }>('GET', `/v1/tickets/${made!.id}`)
  expect(stored.descriptionMd).toContain(directText)
  expect(stored.descriptionMd).not.toContain(secretText)
  expect(stored.descriptionMd).not.toContain(doc.id)
  expect((await owner.json<{ revisionNo: number }>('GET', `/v1/docs/${doc.id}`)).revisionNo).toBe(doc.revisionNo)

  await member.page.goto(w(`/projects/${target.id}/work?panel=ticket:${made!.id}`))
  await expect(member.page.locator('aside.ticket-panel')).toContainText(directTitle)
  await expect(member.page.locator('aside.ticket-panel')).toContainText(directText)
  await expect(member.page.locator('aside.ticket-panel')).not.toContainText(doc.title)
  journal.write('stage', 'PFI-105 private Doc audience change', 'member gained target Project access immediately before create; ticket has no private quote or Doc source; the original Doc stayed unchanged')
})

test('channel and thread Ticket panels restore each person’s own draft and text selection', async ({}, testInfo) => {
  const tag = randomUUID().slice(0, 6)
  const project = await owner.json<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU panel ${tag}`, ticketPrefix: `P${tag.toUpperCase()}`, teamIds: [],
  })
  expect((await owner.api('PUT', `/v1/projects/${project.id}/grants/${ids.member}`, { role: 'EDITOR' })).status()).toBe(204)
  const ticket = await owner.json<{ id: string; title: string; key: string }>('POST', `/v1/projects/${project.id}/tickets`, { title: `MU panel ticket ${tag}` })
  const channel = await owner.json<{ id: string; conversationId?: string }>('POST', `/v1/workspaces/${workspaceId}/channels`, {
    name: `mu-panel-${tag}`, visibility: 'PUBLIC', projectId: project.id,
  })
  const conversationId = channel.conversationId ?? channel.id
  const ref = `[ticket](penfii:ticket/${ticket.id})`
  const headers = { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() }
  const rootResponse = await owner.api('POST', `/v1/conversations/${conversationId}/messages`, { bodyMd: `root ${tag}`, threadRootId: null, replyToId: null })
  expect(rootResponse.status()).toBe(201)
  const root = await rootResponse.json() as { id: string }
  const replyResponse = await owner.context.request.post(`${baseURL}/v1/conversations/${conversationId}/messages`, {
    headers, data: { bodyMd: `reply ${ref}`, threadRootId: root.id, replyToId: null },
  })
  expect(replyResponse.status()).toBe(201)
  const channelMessage = await owner.context.request.post(`${baseURL}/v1/conversations/${conversationId}/messages`, {
    headers: { ...headers, 'idempotency-key': randomUUID() }, data: { bodyMd: `channel ${ref}`, threadRootId: null, replyToId: null },
  })
  expect(channelMessage.status()).toBe(201)
  for (let index = 0; index < 32; index += 1) {
    expect((await owner.api('POST', `/v1/conversations/${conversationId}/messages`, {
      bodyMd: `channel history ${index} ${tag}`, threadRootId: null, replyToId: null,
    })).status()).toBe(201)
    expect((await owner.api('POST', `/v1/conversations/${conversationId}/messages`, {
      bodyMd: `thread history ${index} ${tag}${index === 31 ? ` ${ref}` : ''}`, threadRootId: root.id, replyToId: null,
    })).status()).toBe(201)
  }

  const address = w(`/c/${conversationId}`)
  await Promise.all([owner.page.goto(address), member.page.goto(w(`/c/${conversationId}/t/${root.id}`))])
  const channelScroller = owner.page.locator('.scroller').first()
  const threadScroller = member.page.locator('.thread-column .scroller')
  await expect.poll(async () => channelScroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  await expect.poll(async () => threadScroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  await channelScroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
  await threadScroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
  const channelBox = await channelScroller.boundingBox()
  const threadBox = await threadScroller.boundingBox()
  expect(channelBox).not.toBeNull()
  expect(threadBox).not.toBeNull()
  await owner.page.mouse.move(channelBox!.x + channelBox!.width / 2, channelBox!.y + channelBox!.height / 2)
  await owner.page.mouse.wheel(0, -160)
  await member.page.mouse.move(threadBox!.x + threadBox!.width / 2, threadBox!.y + threadBox!.height / 2)
  await member.page.mouse.wheel(0, -160)
  await expect.poll(() => channelScroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await expect.poll(() => threadScroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  const scrollAnchor = (scroller: import('@playwright/test').Locator) => scroller.evaluate((el) => {
    const viewport = el.getBoundingClientRect()
    const center = viewport.top + viewport.height / 2
    const message = Array.from(el.querySelectorAll<HTMLElement>('article[data-message-id]')).find((row) => {
      const rect = row.getBoundingClientRect()
      return rect.top <= center && rect.bottom > center
    })
    return message ? { id: message.dataset.messageId, top: message.getBoundingClientRect().top - viewport.top } : null
  })
  const channelDraft = owner.page.locator('.conversation textarea.md-textarea')
  await channelDraft.fill(`owner channel draft ${tag}`)
  await channelDraft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 13))
  const channelChip = owner.page.locator('a.link-chip-ticket').filter({ hasText: ticket.title }).last()
  await channelChip.scrollIntoViewIfNeeded()
  const channelAnchor = await scrollAnchor(channelScroller)
  const beforePanelScroll = await channelScroller.evaluate((el) => el.scrollTop)
  expect(channelAnchor).not.toBeNull()
  await channelChip.click()
  const ownerPanel = owner.page.locator('aside.ticket-panel')
  await expect(ownerPanel).toContainText(ticket.title)
  await owner.page.setViewportSize({ width: 390, height: 844 })
  await expect(ownerPanel).toBeVisible()
  await owner.page.screenshot({ path: testInfo.outputPath('pfi107-channel-panel-mobile.png') })
  const panelScroll = await channelScroller.evaluate((el) => el.scrollTop)
  // At phone width the panel is full screen and uses Back in its header.
  await owner.page.goBack()
  await expect(ownerPanel).toHaveCount(0)
  await expect(channelDraft).toHaveValue(`owner channel draft ${tag}`)
  expect(await channelDraft.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([6, 13])
  const restoredChannelTop = await channelScroller.evaluate((el, id) => {
    const row = el.querySelector<HTMLElement>(`article[data-message-id="${id}"]`)
    if (!row) throw new Error('the channel scroll anchor was not rendered')
    return row.getBoundingClientRect().top - el.getBoundingClientRect().top
  }, channelAnchor!.id)
  journal.write('stage', 'PFI-107 channel scroll positions', JSON.stringify({ beforePanelScroll, panelScroll, afterBack: await channelScroller.evaluate((el) => el.scrollTop), beforeAnchor: channelAnchor, restoredChannelTop }))
  expect(Math.abs(restoredChannelTop - channelAnchor!.top)).toBeLessThan(80)

  const thread = member.page.locator('.thread-column')
  const replyDraft = thread.locator('textarea.md-textarea')
  await replyDraft.fill(`member thread draft ${tag}`)
  await replyDraft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 13))
  const threadChip = thread.locator('a.link-chip-ticket').last()
  await threadChip.scrollIntoViewIfNeeded()
  const threadAnchor = await scrollAnchor(threadScroller)
  const beforeThreadScroll = await threadScroller.evaluate((el) => el.scrollTop)
  expect(threadAnchor).not.toBeNull()
  await threadChip.click()
  const memberPanel = member.page.locator('aside.ticket-panel')
  await expect(memberPanel).toContainText(ticket.title)
  await member.page.setViewportSize({ width: 1440, height: 900 })
  await expect(memberPanel).toBeVisible()
  await member.page.screenshot({ path: testInfo.outputPath('pfi107-thread-panel-wide.png') })
  member.allow(new RegExp(`GET .*tickets/${ticket.id}/attachments .*ERR_ABORTED`))
  await member.page.keyboard.press('Escape')
  await expect(member.page).toHaveURL(new RegExp(`/t/${root.id}$`))
  await expect(replyDraft).toHaveValue(`member thread draft ${tag}`)
  expect(await replyDraft.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([7, 13])
  const restoredThreadTop = await threadScroller.evaluate((el, id) => {
    const row = el.querySelector<HTMLElement>(`article[data-message-id="${id}"]`)
    if (!row) throw new Error('the thread scroll anchor was not rendered')
    return row.getBoundingClientRect().top - el.getBoundingClientRect().top
  }, threadAnchor!.id)
  journal.write('stage', 'PFI-107 thread scroll positions', JSON.stringify({ beforeThreadScroll, afterPanel: await threadScroller.evaluate((el) => el.scrollTop), beforeAnchor: threadAnchor, restoredThreadTop }))
  expect(Math.abs(restoredThreadTop - threadAnchor!.top)).toBeLessThan(80)
  await owner.page.setViewportSize({ width: 1360, height: 900 })
  journal.write('stage', 'PFI-107 channel/thread panel', 'two actors kept independent channel/thread drafts and selection offsets after panel close and viewport changes')
})

test('a failed attachment send retries once without losing the draft or duplicating the file', async () => {
  const tag = randomUUID().slice(0, 6)
  const project = await owner.json<{ id: string }>('POST', `/v1/workspaces/${workspaceId}/projects`, {
    name: `MU attachment retry ${tag}`, ticketPrefix: `A${tag.toUpperCase()}`, teamIds: [],
  })
  expect((await owner.api('PUT', `/v1/projects/${project.id}/grants/${ids.member}`, { role: 'EDITOR' })).status()).toBe(204)
  const channel = await owner.json<{ id: string; conversationId?: string }>('POST', `/v1/workspaces/${workspaceId}/channels`, {
    name: `mu-attachment-${tag}`, visibility: 'PUBLIC', projectId: project.id,
  })
  const conversationId = channel.conversationId ?? channel.id
  const address = w(`/c/${conversationId}`)
  await Promise.all([owner.page.goto(address), member.page.goto(address)])
  const composer = owner.page.locator('.composer').first()
  const box = composer.getByRole('textbox', { name: 'Write a message' })
  const attach = async () => {
    const chooser = owner.page.waitForEvent('filechooser')
    await composer.getByRole('button', { name: 'Attach file' }).click()
    await (await chooser).setFiles({ name: `retry-${tag}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`file ${tag}`) })
  }
  const text = `Keep this message and retry ${tag}`
  await box.fill(text)
  await attach()
  const remove = composer.getByRole('button', { name: `Remove file: retry-${tag}.txt` })
  await expect(remove).toBeVisible()
  await remove.click()
  await expect(remove).toHaveCount(0)
  await expect(box).toHaveValue(text)

  await attach()
  await expect(remove).toBeVisible()
  // A request the test aborted: WebKit words it "Blocked by Web Inspector", Firefox NS_ERROR_FAILURE.
  owner.allow(/ERR_FAILED|NetworkError|Load failed|Failed to fetch|network connection was lost|Blocked by Web Inspector|NS_ERROR_FAILURE/i)
  let intercepted!: () => void
  const stalled = new Promise<void>((resolve) => { intercepted = resolve })
  await owner.page.route(`**/v1/conversations/${conversationId}/messages`, async (route) => {
    intercepted()
    await route.abort('failed')
  }, { times: 1 })
  await composer.getByRole('button', { name: 'Send', exact: true }).click()
  await stalled
  const failed = owner.page.getByRole('article').filter({ hasText: text }).filter({ hasText: 'Not confirmed' })
  await expect(failed).toBeVisible()
  await expect(composer.getByRole('button', { name: `Remove file: retry-${tag}.txt` })).toBeVisible()
  await expect(box).toHaveValue(text)
  await owner.page.unroute(`**/v1/conversations/${conversationId}/messages`)
  await failed.getByRole('button', { name: 'Retry' }).click()

  const sent = owner.page.getByRole('article').filter({ hasText: text }).filter({ hasText: `retry-${tag}.txt` })
  await expect(sent).toBeVisible()
  await expect(sent).not.toContainText('Not confirmed')
  await expect(composer.locator('.upload-tray')).toHaveCount(0)
  const fromMember = member.page.getByRole('article').filter({ hasText: text })
  await expect(fromMember).toContainText(`retry-${tag}.txt`)
  const persisted = await owner.json<Array<{ bodyMd: string; attachments: Array<{ filename: string }> }>>('GET', `/v1/conversations/${conversationId}/messages`)
  const matches = persisted.filter((message) => message.bodyMd === text)
  expect(matches).toHaveLength(1)
  expect(matches[0]!.attachments.map((file) => file.filename)).toEqual([`retry-${tag}.txt`])
  journal.write('stage', 'PFI-099 failed attachment retry', 'removing a ready attachment preserved typed text; a controlled send failure retained the attachment; one retry delivered exactly one message and one attachment to the other user')
})

test('mentions and read state belong to each person', async () => {
  type Inbox = { items: Array<{ id: string; type?: string; kind?: string; title?: string; summary?: unknown } & Record<string, unknown>> }
  const inbox = async (actor: Actor) => JSON.stringify(await actor.json<Inbox>('GET', `/v1/workspaces/${workspaceId}/inbox?view=inbox`))
  const unread = async (actor: Actor) => {
    const space = await actor.json<{ channels: Array<{ id: string; unreadCount: number }> }>('GET', `/v1/workspaces/${workspaceId}/space`)
    return space.channels.find((channel) => channel.id === room.id)?.unreadCount ?? -1
  }
  // member and member2 look elsewhere so the room collects unread messages for them.
  await Promise.all([member, member2].map((actor) => actor.act('go to Home', async () => {
    await actor.page.goto(w())
    await expect(actor.page.getByRole('heading', { name: workspaceName, level: 1 })).toBeVisible()
  })))
  const before = { member: await unread(member), member2: await unread(member2) }
  const marker = `mention-${stamp}`
  await owner.act('mention MU Member in the room', async () => {
    await owner.page.goto(projectUrl(`/chat/${room.id}`))
    const box = owner.page.getByRole('textbox', { name: 'Write a message' })
    await box.click()
    await owner.page.keyboard.type(`${marker} hello `)
    await owner.page.keyboard.type('@MU')
    const menu = owner.page.getByRole('listbox', { name: 'Mentions and references' })
    await expect(menu).toBeVisible()
    await menu.getByRole('option', { name: `${people.member.name} Not a member of this channel`, exact: true }).click()
    await expect(menu).toHaveCount(0)
    const posted = apiResponse(owner.page, 'POST', /\/messages$/)
    await owner.page.getByRole('button', { name: 'Send' }).click()
    expect((await posted).status()).toBeLessThan(300)
  })
  await expect.poll(() => inbox(member)).toContain(marker)
  expect(await inbox(member2), 'member2 was not mentioned').not.toContain(marker)
  expect(await inbox(owner), 'the author gets no inbox item for their own mention').not.toContain(marker)
  await expect.poll(() => unread(member)).toBe(before.member + 1)
  await expect.poll(() => unread(member2)).toBe(before.member2 + 1)
  await expect.poll(() => unread(owner), { message: 'opening the room clears the author’s unread count' }).toBe(0)

  await member.act('see the mention in the Inbox (live) and open the room', async () => {
    await member.page.goto(w('/inbox'))
    await expect(member.page.getByText(new RegExp(marker)).first()).toBeVisible()
    await member.page.goto(projectUrl(`/chat/${room.id}`))
    await expect(member.page.getByRole('article').filter({ hasText: marker })).toBeVisible()
  })
  await expect.poll(() => unread(member)).toBe(0)
  expect(await unread(member2), 'member reading the room leaves member2 unread').toBe(before.member2 + 1)
  await member2.act('find the mention absent from the own Inbox', async () => {
    await member2.page.goto(w('/inbox'))
    await expect(member2.page.getByRole('heading', { name: /Inbox/ }).first()).toBeVisible()
    await expect(member2.page.getByText(new RegExp(marker))).toHaveCount(0)
  })
})

test('private channel membership and Project participation change while the person looks', async () => {
  await member.act('open the private channel', async () => {
    await member.page.goto(projectUrl(`/chat/${secret.id}`))
    await expect(member.page.getByRole('heading', { name: `# ${secret.name}`, level: 1 })).toBeVisible()
  })
  member.allow(/^40[34] /)
  // The removal ends the conversation socket with 4404 (a normal end): no refused reconnect to allow.
  member.allow(/The connection to wss?:\/\/.*\/v1\/ws\?conversationId=.* was interrupted while the page was loading/)
  // The member writes while the owner removes them: either the message got in before (and the owner sees it) or it
  // is refused (and nobody sees it). Never "sent" on one screen and missing on the other.
  const text = `racing the removal ${stamp}`
  await member.page.getByRole('textbox', { name: 'Write a message' }).click()
  await member.page.keyboard.type(text)
  await owner.page.goto(projectUrl(`/chat/${secret.id}?settings=1&members=1`))
  const dialog = owner.page.getByRole('dialog', { name: 'Add people to this channel' })
  const row = dialog.getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: people.member.name })
  await row.getByRole('button', { name: 'Remove' }).click()
  const confirm = owner.page.getByRole('alertdialog').or(owner.page.getByRole('dialog').filter({ hasText: 'Remove MU Member from this channel?' })).last()
  await expect(confirm).toBeVisible()
  const [removed, sent] = await together(
    () => owner.act('confirm removing MU Member', async () => {
      const done = apiResponse(owner.page, 'DELETE', /\/channels\/.*\/members\//)
      await confirm.getByRole('button', { name: 'Remove' }).click()
      return done
    }),
    () => member.act('press Send', async () => {
      // "Sent" or "composer gone" is decided by what cannot arrive late: the request leaving the page, or the composer
      // going. (The response of a request that was never made, or the click's own result, can both come too late: the
      // removal may reach the page between finding the button and the click handler, and then nothing is sent.)
      const left = member.page.waitForRequest((request) => request.method() === 'POST' && /\/messages$/.test(new URL(request.url()).pathname))
      const composerGone = expect(member.page.getByRole('textbox', { name: 'Write a message' })).toHaveCount(0, { timeout: 30_000 }).then(() => null)
      void left.catch(() => undefined)
      void composerGone.catch(() => undefined)
      await member.page.getByRole('button', { name: 'Send' }).click({ timeout: 5_000 }).catch(() => undefined)
      const request = await Promise.race([left, composerGone])
      if (!request) return null
      const response = await request.response()
      if (!response) throw new Error('the Send request was made but got no response')
      return response
    }),
  )
  journal.write('stage', 'removal race', `remove ${removed.status()}, send ${sent ? String(sent.status()) : 'composer gone before Send'}`)
  expect(removed.status()).toBeLessThan(300)
  const messages = JSON.stringify(await owner.json<unknown>('GET', `/v1/conversations/${secret.id}/messages`))
  expect(messages.includes(text), 'the message exists exactly when the send succeeded').toBe(sent !== null && sent.status() < 300)

  const lost = await showsLive(member, 'losing the private channel', () => expect(notFound(member.page)).toBeVisible({ timeout: 8_000 }))
  if (!lost) {
    await member.page.reload()
    await expect(notFound(member.page)).toBeVisible()
  }
  await expect(sidebar(member.page).getByRole('link', { name: `# ${secret.name}` })).toHaveCount(0)
  const refused = await member.api('GET', `/v1/conversations/${secret.id}/messages`)
  expect([403, 404]).toContain(refused.status())

  // Project participation: member2 is let out of the Project while looking at its channel, then let in again.
  const channelSocket = conversationSocketReady(member2.page, room.id)
  // The page marks what it shows as read a moment after the rows appear (when there is anything unread). That mark
  // must be answered before the removal, or it can be on its way when the access goes and be refused with 404.
  const latest = Math.max(...(await owner.json<Array<{ streamSeq: number }>>('GET', `/v1/conversations/${room.id}/messages`)).map((item) => item.streamSeq))
  const stored = await member2.json<{ readThroughSeq: number }>('GET', `/v1/conversations/${room.id}`)
  const marked = latest > stored.readThroughSeq
    ? member2.page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/v1/conversations/${room.id}/read`)
    : null
  await member2.act('open the Project-members channel', async () => {
    await member2.page.goto(projectUrl(`/chat/${room.id}`))
    await expect(member2.page.getByRole('heading', { name: `# ${room.name}`, level: 1 })).toBeVisible()
    await channelSocket
    await marked
  })
  // Losing the Project ends the conversation socket in the socket itself (close code 4404): a normal end, so the browser
  // shows no refused handshake, no failed request and no further attempt. Nothing is allowed for it here.
  await owner.act('remove MU Member Two from the Project', async () => {
    await owner.page.goto(projectUrl('/settings'))
    const permissions = owner.page.getByRole('region', { name: 'Permissions' })
    const done = apiResponse(owner.page, 'DELETE', /\/grants\//)
    await permissions.getByRole('button', { name: `Remove ${people.member2.name}` }).click()
    // Removing access is confirmed first (PR-21).
    await owner.page.getByRole('dialog', { name: 'Remove access?' }).getByRole('button', { name: 'Remove access' }).click()
    expect((await done).status()).toBeLessThan(300)
  })
  // Finding MU-2 (since v0.1.0, fixed in v0.2.1): a person who read the channel only through their Project role holds
  // no channel membership, and nothing told their open page. The removal now closes their sockets and has their
  // Space read again, so the page says it at once instead of keeping a channel that refuses every message.
  await member2.act('see the Project channel go without a reload', async () => {
    await expect(member2.page.getByText('You are not part of this project.').or(notFound(member2.page)).first()).toBeVisible({ timeout: 8_000 })
    await expect(member2.page.getByRole('textbox', { name: 'Write a message' })).toHaveCount(0)
    await expect(sidebar(member2.page).getByRole('link', { name: `# ${room.name}` })).toHaveCount(0)
  })
  expect([403, 404]).toContain((await member2.api('GET', `/v1/conversations/${room.id}/messages`)).status())

  await owner.act('give MU Member Two the Editor role again', async () => {
    const permissions = owner.page.getByRole('region', { name: 'Permissions' })
    await permissions.getByRole('combobox', { name: 'Role', exact: true }).selectOption({ label: 'Editor' })
    await permissions.getByRole('textbox', { name: 'Add a person' }).fill(people.member2.name)
    const [done] = await Promise.all([
      apiResponse(owner.page, 'PUT', /\/grants\//),
      permissions.getByRole('listitem').getByRole('button', { name: people.member2.name, exact: true }).click(),
    ])
    expect(done.status()).toBe(204)
  })
  await member2.act('read the Project-members channel again (it follows participation)', async () => {
    await member2.page.goto(projectUrl(`/chat/${room.id}`))
    await expect(member2.page.getByRole('heading', { name: `# ${room.name}`, level: 1 })).toBeVisible()
    await expect(member2.page.getByRole('article').first()).toBeVisible()
  })
})

// Finding MU-3 (since v0.1.0, fixed in v0.2.1): the header of a private Project channel counted and pictured the
// Project's members, not the channel's, so member2, who cannot open the channel, was shown as one of its members.
test('a private channel header counts the channel members, not the Project members', async () => {
  const members = await owner.json<{ items: unknown[] }>('GET', `/v1/channels/${secret.id}/members`)
  await owner.act('read the private channel header', async () => {
    await owner.page.goto(projectUrl(`/chat/${secret.id}`))
    const header = owner.page.locator('header.context-bar')
    await expect(header.getByRole('heading', { name: `# ${secret.name}`, level: 1 })).toBeVisible()
    journal.write(owner.tag, 'shown', `header: ${await header.locator('p').first().innerText()}; channel members ${members.items.length}`)
    await expect(header.locator('p').first()).toContainText(`${members.items.length} members`, { timeout: 3_000 })
  })
})

test('signing out in one browser ends only that session', async () => {
  // Finding MU-4 (low, not an application fault): signing out within a moment of the page loading, while the user
  // socket's first handshake is still on its way, has that handshake refused (the session is gone) and Firefox logs
  // it. A person signs out from a page that has settled, so the test does too, and then allows no socket error.
  const second = await stage.enter(people.member, member.engine === 'chromium' ? 'webkit' : 'chromium')
  await expect(second.page.getByRole('button', { name: people.member.name, exact: true })).toBeVisible()
  await member.act('sign out from the account menu', async () => {
    const settled = userSocketReady(member.page)
    await member.page.goto(w())
    await settled
    await member.page.getByRole('button', { name: people.member.name, exact: true }).click()
    await member.page.getByRole('menu', { name: people.member.name }).getByRole('menuitem', { name: 'Sign out' }).click()
    // M62: writing this browser still holds is named, and signing out asks first. MU Member holds some exactly when they
    // lost the document race above (the re-applied text is left unsaved), so the test answers the question when it is asked.
    const unsent = member.page.getByRole('dialog', { name: 'Something is not sent yet' })
    await expect(unsent.or(member.page.getByLabel('Email'))).toBeVisible()
    if (await unsent.isVisible()) {
      journal.write(member.tag, 'shown', `before signing out: ${(await unsent.getByRole('paragraph').allInnerTexts()).join(' ')}`)
      await unsent.getByRole('button', { name: 'Remove and sign out' }).click()
    }
    await expect(member.page).toHaveURL(/\/login/)
  })
  member.allow(/^401 /)
  expect((await member.api('GET', '/v1/me')).status(), 'the signed-out session is gone').toBe(401)
  const after = await Promise.all([second, owner, member2, outsider, admin].map(async (actor) => {
    const me = await actor.api('GET', '/v1/me')
    return `${actor.tag}:${me.status()}`
  }))
  journal.write('stage', 'after sign-out', after.join(' '))
  expect(after.every((entry) => entry.endsWith(':200')), 'every other session, the same person on another browser included, still works').toBe(true)
  await together(
    () => second.act('keep working as MU Member in Chromium', async () => {
      await second.page.goto(projectUrl(`/chat/${room.id}`))
      expect((await send(second, `still here ${stamp}`)).status()).toBeLessThan(300)
    }),
    () => owner.act('keep working', async () => {
      await owner.page.goto(projectUrl('/work'))
      await expect(owner.page.getByRole('region', { name: 'Todo' })).toBeVisible()
    }),
    () => member2.act('keep working and see the message', async () => {
      await member2.page.goto(projectUrl(`/chat/${room.id}`))
      await expect(member2.page.getByRole('article').filter({ hasText: `still here ${stamp}` })).toBeVisible()
    }),
  )
  // What one person opened does not move another: each page stays where its own person left it.
  expect(new URL(owner.page.url()).pathname).toMatch(/\/work$/)
  expect(new URL(member2.page.url()).pathname).toContain(`/chat/${room.id}`)
  await member.logIn()
})
