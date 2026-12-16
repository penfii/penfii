import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// A Project role or a Team membership given or taken, while the person has their lists open: the Projects list, My Work,
// the favourites (Saved) and a search already on screen follow without a reload. The role or Team ends the person's user
// socket; opening again, the socket makes these lists read again (useUserSocket). Adding a person to a Team tells them too.

const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

/** The person's pages, each with its user socket ready, so a change reaches them as a notice, not as part of loading. */
async function openLists(context: BrowserContext, workspaceId: string, word: string, projectsUrl = `/w/${workspaceId}/projects`): Promise<Record<'projects' | 'myWork' | 'saved' | 'search', Page>> {
  const urls = {
    projects: projectsUrl,
    myWork: `/w/${workspaceId}/my-work`,
    saved: `/w/${workspaceId}/saved`,
    search: `/w/${workspaceId}/search?q=${word}`,
  }
  const pages = {} as Record<keyof typeof urls, Page>
  for (const [name, url] of Object.entries(urls) as Array<[keyof typeof urls, string]>) {
    const page = await context.newPage()
    const ready = new Promise<void>((resolve) => {
      page.on('websocket', (socket) => {
        if (socket.url().endsWith('/v1/ws/user')) socket.on('framereceived', (frame) => { if (String(frame.payload).includes('user.ready')) resolve() })
      })
    })
    await page.goto(url)
    await ready
    pages[name] = page
  }
  return pages
}

/** Opens the page again and waits for its user socket, as `openLists` does. */
async function reloadReady(page: Page): Promise<void> {
  const ready = new Promise<void>((resolve) => {
    page.on('websocket', (socket) => {
      if (socket.url().endsWith('/v1/ws/user')) socket.on('framereceived', (frame) => { if (String(frame.payload).includes('user.ready')) resolve() })
    })
  })
  await page.reload()
  await ready
}

async function setUp(request: APIRequestContext, withTeam: boolean) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const word = `zl${tag}`
  const person = await owner.newPerson(workspaceId, `lists${tag}`)
  const personRequest = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const personApi = await apiAs(personRequest, person.email)
  const personId = (await personApi.me()).id
  const ownerId = (await owner.me()).id
  let team: { id: string } | null = null
  if (withTeam) team = await call(request, 'POST', `/v1/workspaces/${workspaceId}/teams`, { name: `QA lists ${tag}`, description: null, members: [{ userId: ownerId, role: 'MANAGER' }] })
  const project = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/projects`, { name: `QA lists ${tag}`, teamIds: team ? [team.id] : [], ticketPrefix: `L${tag.toUpperCase()}`.slice(0, 7) })
  // A link gives a Team's members nothing; the participation role does (for those in the Team now and those who join).
  if (team) await call(request, 'PUT', `/v1/projects/${project.id}/teams/${team.id}/participation`, { role: 'EDITOR' })
  return { workspaceId, word, person, personId, personApi, personRequest, project, team }
}

async function expectLists(pages: Record<string, Page>, projectId: string, word: string, shown: boolean, timeout = 15_000) {
  const count = shown ? 1 : 0
  const ticket = (page: Page) => page.getByText(page === pages.search ? word : `Ticket ${word}`)
  await expect(pages.projects.locator(`a[href*="/projects/${projectId}"]`).first()).toBeVisible({ visible: shown, timeout } as never).catch(async () => {
    await expect(pages.projects.locator(`a[href*="/projects/${projectId}"]`)).toHaveCount(shown ? 1 : 0, { timeout })
  })
  await expect(ticket(pages.myWork).first()).toHaveCount(count, { timeout })
  await expect(ticket(pages.saved).first()).toHaveCount(count, { timeout })
  await expect(ticket(pages.search).first()).toHaveCount(count, { timeout })
}

test('a Project role given or taken: the open Projects list, My Work, Saved and search follow without a reload', async ({ browser, request }) => {
  const { workspaceId, word, personId, person, personApi, personRequest, project } = await setUp(request, false)
  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
  const page0 = await context.newPage()
  await logIn(page0, person.email)
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })
  const ticket = await call<{ id: string }>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `Ticket ${word}`, hierarchyKind: 'TASK', assigneeId: personId })
  await call(personRequest, 'PUT', `/v1/workspaces/${workspaceId}/favorites`, { kind: 'TICKET', targetId: ticket.id })
  await expect.poll(async () => JSON.stringify(await call(personRequest, 'GET', `/v1/workspaces/${workspaceId}/search?q=${word}`)).includes(word), { timeout: 30_000 }).toBe(true)
  const pages = await openLists(context, workspaceId, word)
  // Setup, not the thing under test: the index may take a moment to show a new Ticket to the search page, so the page asks again until it does.
  await expect(async () => {
    await reloadReady(pages.search)
    await expect(pages.search.getByText(word).first()).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 40_000 })
  await expectLists(pages, project.id, word, true)

  await call(request, 'DELETE', `/v1/projects/${project.id}/grants/${personId}`)
  await expectLists(pages, project.id, word, false)

  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${personId}`, { role: 'EDITOR' })
  await expectLists(pages, project.id, word, true)
  void personApi
})

test('a Team membership given or taken: the open Docs hub and My Work follow without a reload', async ({ browser, request }) => {
  const { workspaceId, word, personId, person, personRequest, project, team } = await setUp(request, true)
  await call(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `Page ${word}`, visibility: 'PROJECT', projectId: project.id, scopeProjectId: project.id })
  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
  const page0 = await context.newPage()
  await logIn(page0, person.email)
  const pages = await openLists(context, workspaceId, word, `/w/${workspaceId}/docs`)
  const doc = pages.projects.getByRole('navigation').getByText(`Page ${word}`)
  await expect(doc).toHaveCount(0)

  await call(request, 'PUT', `/v1/workspaces/${workspaceId}/teams/${team!.id}/members/${personId}`, { role: 'MEMBER' })
  const spaceHas = async () => JSON.stringify(await call(personRequest, 'GET', `/v1/workspaces/${workspaceId}/space`)).includes(project.id)
  expect(await spaceHas(), 'the server gives the person the Project through the Team').toBe(true)
  const treeHas = async () => JSON.stringify(await call(personRequest, 'GET', `/v1/workspaces/${workspaceId}/docs/tree`)).includes(`Page ${word}`)
  expect(await treeHas(), 'the server lists the Project page for the Team member').toBe(true)
  await expect(doc).toBeVisible({ timeout: 15_000 })
  await call(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `Ticket ${word}`, hierarchyKind: 'TASK', assigneeId: personId })
  await reloadReady(pages.myWork)
  await expect(pages.myWork.getByText(`Ticket ${word}`).first()).toBeVisible({ timeout: 15_000 })

  await call(request, 'DELETE', `/v1/workspaces/${workspaceId}/teams/${team!.id}/members/${personId}`)
  await expect(doc).toHaveCount(0, { timeout: 15_000 })
  await expect(pages.myWork.getByText(`Ticket ${word}`)).toHaveCount(0, { timeout: 15_000 })
})
