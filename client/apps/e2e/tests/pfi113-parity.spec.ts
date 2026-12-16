import { randomUUID } from 'node:crypto'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import type { Client } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { SdkOAuth, connectWithScopes, gatewayUrl } from '../support/mcpSdk'

// PFI-113 API/MCP parity, run against the real product: the same request on the HTTP route and the MCP tool must be refused or
// accepted alike, and a refusal must leave no trace in the database-backed state read back through the other interface. These
// are the contract defects the parity investigation confirmed at runtime (coord/reports/fu-parity-gaps.md), each pinned here.
// Left behind on the stack: `e2e-parity-*` Projects, Channels, Docs and one invitation-free Workspace state (tokens revoked).

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
test.describe.configure({ mode: 'serial' })

const SCOPES = ['workspace:read', 'member:read', 'member:write', 'ticket:read', 'ticket:write', 'project:read', 'project:write', 'doc:read', 'doc:write', 'conversation:read', 'conversation:write', 'plan:read', 'plan:write', 'personal:read', 'personal:write']
const HEADERS = { 'x-penfii-client': '1' }

type Result = { isError: boolean; data: Record<string, any> }

let mcp: { client: Client; provider: SdkOAuth }
test.beforeAll(async ({ browser }) => {
  const provider = new SdkOAuth('e2e-sdk-parity', SCOPES.join(' '))
  mcp = { client: (await connectWithScopes(browser, accountA.email, provider, SCOPES)).client, provider }
})
test.afterAll(async () => {
  await mcp?.client.close()
})

async function tool(name: string, args: Record<string, unknown>): Promise<Result> {
  const result = await mcp.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text?: string }> }
  const data = result.structuredContent ?? (result.content[0]?.text ? JSON.parse(result.content[0].text) as Record<string, any> : {})
  return { isError: Boolean(result.isError), data }
}
const code = (result: Result) => (result.data.error as { code?: string } | undefined)?.code

async function http(request: APIRequestContext, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: unknown) {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : {}) as any }
}

test('a call without a required argument, or with a mistyped one, is refused and changes nothing (Doc participants, Sprint close, invitation Team)', async ({ request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)

  // Doc participants: omitting the list used to empty it, the manager included.
  const own = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const bravoId = await apiAs(own, accountB.email).then((bravo) => bravo.me()).then((me) => me.id).finally(() => own.dispose())
  const doc = (await http(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `e2e-parity-doc-${tag}`, visibility: 'WORKSPACE', participants: [{ userId: bravoId, role: 'EDITOR' }] })).body
  const before = (await http(request, 'GET', `/v1/docs/${doc.id}/participants`)).body as Array<{ userId: string }>
  expect(before.map((p) => p.userId)).toContain(bravoId)
  const omitted = await tool('doc_set_participants', { docId: doc.id })
  expect(omitted.isError).toBe(true)
  expect(code(omitted)).toBe('invalid_arguments')
  expect((omitted.data.error as { message: string }).message).toContain('participants')
  expect((await http(request, 'PUT', `/v1/docs/${doc.id}/participants`, {})).status).toBe(400)
  expect((await http(request, 'GET', `/v1/docs/${doc.id}/participants`)).body).toEqual(before)

  // Sprint close: a malformed carry Sprint used to complete the Sprint and send the open work to the backlog.
  const project = await api.createProject(workspaceId, `e2e-parity-p-${tag}`)
  const sprint = await api.createSprint(project.id, `e2e-parity-s-${tag}`, '2026-12-01', '2026-12-14')
  const started = await api.sprintCommand(sprint.id, 'start', sprint.version)
  const carried = await tool('sprint_complete', { sprintId: sprint.id, expectedVersion: started.version, carryToSprintId: 'not-a-uuid' })
  expect(code(carried)).toBe('invalid_arguments')
  expect((await http(request, 'POST', `/v1/sprints/${sprint.id}/commands/complete`, { expectedVersion: started.version, carryToSprintId: 'not-a-uuid' })).status).toBe(400)
  const planning = (await http(request, 'GET', `/v1/projects/${project.id}/planning`)).body
  expect((planning.sprints as Array<{ id: string; state: string }>).find((s) => s.id === sprint.id)?.state).toBe('ACTIVE')

  // Invitation: a malformed Team used to be dropped and the invitation made without it.
  const invitations = async () => ((await http(request, 'GET', `/v1/workspaces/${workspaceId}/invitations`)).body as unknown[]).length
  const count = await invitations()
  const invite = await tool('invitation_create', { workspaceId, email: `e2e-parity-${tag}@example.test`, teamId: 'not-a-uuid' })
  expect(code(invite)).toBe('invalid_arguments')
  expect((await http(request, 'POST', `/v1/workspaces/${workspaceId}/invitations`, { email: `e2e-parity2-${tag}@example.test`, role: 'MEMBER', teamId: 'not-a-uuid' })).status).toBe(400)
  expect(await invitations()).toBe(count)

  // An argument the tool does not list, and a list of the wrong type, are refused with the field named.
  const known = await api.createTicket(project.id, 'argument typo')
  const typo = await tool('ticket_get', { ticketId: known.id, tiketId: 'x' })
  expect(code(typo)).toBe('invalid_arguments')
  expect((typo.data.error as { message: string }).message).toContain('tiketId')
})

test('a retired key does not switch the argument check off, and a malformed call reveals nothing about a hidden resource', async ({ request, browser }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const own = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  const bravoId = await apiAs(own, accountB.email).then((bravo) => bravo.me()).then((me) => me.id).finally(() => own.dispose())

  // `markdown` / `representation` next to a malformed call: the whole call is refused and nothing changes.
  const doc = (await http(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `e2e-parity-retired-${tag}`, visibility: 'WORKSPACE', participants: [{ userId: bravoId, role: 'EDITOR' }] })).body
  const people = async () => (await http(request, 'GET', `/v1/docs/${doc.id}/participants`)).body
  const before = await people()
  for (const retired of [{ markdown: 'x' }, { representation: 'metadata' }]) {
    const wiped = await tool('doc_set_participants', { docId: doc.id, ...retired })
    expect(code(wiped)).toBe('invalid_arguments')
  }
  expect(await people()).toEqual(before)
  const project = await api.createProject(workspaceId, `e2e-parity-r-${tag}`)
  const sprint = await api.createSprint(project.id, `e2e-parity-rs-${tag}`, '2026-12-01', '2026-12-14')
  const started = await api.sprintCommand(sprint.id, 'start', sprint.version)
  expect(code(await tool('sprint_complete', { sprintId: sprint.id, expectedVersion: started.version, carryToSprintId: 'not-a-uuid', markdown: 'x' }))).toBe('invalid_arguments')
  const planning = (await http(request, 'GET', `/v1/projects/${project.id}/planning`)).body
  expect((planning.sprints as Array<{ id: string; state: string }>).find((s) => s.id === sprint.id)?.state).toBe('ACTIVE')
  const invitations = async () => ((await http(request, 'GET', `/v1/workspaces/${workspaceId}/invitations`)).body as unknown[]).length
  const count = await invitations()
  expect(code(await tool('invitation_create', { workspaceId, email: `e2e-parity-r-${tag}@example.test`, teamId: 'not-a-uuid', markdown: 'x' }))).toBe('invalid_arguments')
  expect(await invitations()).toBe(count)
  // The tools that do guide the retired key still say what to send instead.
  const ticket = await api.createTicket(project.id, 'retired key')
  const guided = await tool('ticket_update', { ticketId: ticket.id, expectedRevision: ticket.revisionNo, markdown: 'x' })
  expect(code(guided)).toBe('invalid_arguments')
  expect((guided.data.error as { message: string }).message).toContain('format')

  // Null for an optional argument is absent; all is the Inbox state the Web sends; a null required argument is refused.
  const nulls = await tool('ticket_create', { projectId: project.id, title: `nulls ${tag}`, assigneeId: null, description: null })
  expect(nulls.isError, JSON.stringify(nulls.data)).toBe(false)
  expect((await tool('inbox_list', { workspaceId, state: 'all' })).isError).toBe(false)
  expect(code(await tool('ticket_create', { projectId: project.id, title: null }))).toBe('invalid_arguments')

  // A hidden Ticket and a missing one answer a malformed call alike: the person who may not read the Ticket learns nothing from it.
  const secret = await api.createProject(workspaceId, `e2e-parity-hidden-${tag}`)
  const hiddenTicket = await api.createTicket(secret.id, 'hidden')
  const bravo = new SdkOAuth('e2e-sdk-parity-bravo', SCOPES.join(' '))
  const bravoClient = (await connectWithScopes(browser, accountB.email, bravo, SCOPES)).client
  try {
    const ask = async (ticketId: string, args: Record<string, unknown>) => {
      const result = await bravoClient.callTool({ name: 'ticket_comment', arguments: { ticketId, ...args } }) as { isError?: boolean; structuredContent?: Record<string, any> }
      return { isError: Boolean(result.isError), error: result.structuredContent?.error as { code: string; message: string } }
    }
    const missing = randomUUID()
    const good = { body: { format: 'plain', value: 'x' } }
    const hiddenGood = await ask(hiddenTicket.id, good)
    expect(hiddenGood.error.code).toBe('not_found')
    expect((await ask(missing, good)).error).toEqual(hiddenGood.error)
    for (const bad of [{ body: 7, extra: 1 }, {}]) {
      const forHidden = await ask(hiddenTicket.id, bad)
      expect(forHidden.error.code).toBe('invalid_arguments')
      expect((await ask(missing, bad)).error).toEqual(forHidden.error)
    }
  } finally {
    await bravoClient.close()
  }
})

test('a body that repeats a JSON key is refused on /mcp as on every HTTP route', async ({ request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const token = mcp.provider.stored!.access_token
  const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"workspace_overview","arguments":{"workspaceId":"00000000-0000-4000-8000-000000000000","workspaceId":"${workspaceId}"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"x","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}`
  const response = await fetch(gatewayUrl(), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'workspace_overview' }, body })
  const answer = await response.json() as { error?: { code: number }; result?: unknown }
  expect(response.status).toBe(400)
  expect(answer.error?.code).toBe(-32700)
  expect(answer.result).toBeUndefined()
  const labelProject = await api.createProject(workspaceId, `e2e-parity-dup-${randomUUID().slice(0, 6)}`)
  const web = await request.fetch(`/v1/projects/${labelProject.id}/labels`, { method: 'POST', headers: { ...HEADERS, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, data: '{"name":"a","name":"b"}' })
  expect(web.status()).toBe(400)
})

test('a NUL character in a name is a validation failure on both sides, not a server error; a free status change limits reason and comment', async ({ request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-parity-nul-${randomUUID().slice(0, 6)}`)
  const web = await http(request, 'POST', `/v1/projects/${project.id}/labels`, { name: 'a\u0000b' })
  expect(web.status).toBe(400)
  const over = await tool('label_create', { projectId: project.id, name: 'a\u0000b' })
  expect(code(over)).toBe('invalid_arguments')
  expect(((await http(request, 'GET', `/v1/projects/${project.id}/labels`)).body as Array<{ name: string }>).filter((label) => label.name.startsWith('a'))).toEqual([])

  const ticket = await api.createTicket(project.id, 'reason limits')
  const board = await api.board(project.id)
  const target = board.columns.find((column) => column.stateId !== ticket.statusId)!
  const reason = 'r'.repeat(501)
  const refusedWeb = await http(request, 'POST', `/v1/tickets/${ticket.id}/commands/change-status`, { statusId: target.stateId, expectedRevision: ticket.revisionNo, reason })
  expect(refusedWeb.status).toBe(400)
  const refusedMcp = await tool('ticket_change_status', { ticketId: ticket.id, statusId: target.stateId, expectedRevision: ticket.revisionNo, reason })
  expect(code(refusedMcp)).toBe('invalid_arguments')
  const after = (await http(request, 'GET', `/v1/tickets/${ticket.id}`)).body
  expect(after.statusId).toBe(ticket.statusId)
  expect(after.revisionNo).toBe(ticket.revisionNo)
})

test('a message the Web may send and edit (30,000 bytes) can be sent and edited over MCP; the configured limit still holds', async ({ request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-parity-${randomUUID().slice(0, 6)}`, 'PUBLIC')
  const big = 'x'.repeat(30000)
  const sent = await tool('message_send', { conversationId: channel.conversationId, body: { format: 'markdown', value: big } })
  expect(sent.isError, JSON.stringify(sent.data).slice(0, 300)).toBe(false)
  const webEdit = await http(request, 'PATCH', `/v1/messages/${sent.data.id}`, { bodyMd: `${big}y`, expectedVersion: sent.data.version })
  expect(webEdit.status).toBe(200)
  const edited = await tool('message_edit', { messageId: sent.data.id, expectedVersion: webEdit.body.version, body: { format: 'markdown', value: `${big}yz` } })
  expect(edited.isError, JSON.stringify(edited.data).slice(0, 300)).toBe(false)
  const stale = await tool('message_edit', { messageId: sent.data.id, expectedVersion: webEdit.body.version, body: { format: 'markdown', value: 'late' } })
  expect(code(stale)).toBe('version_conflict')
  expect(Object.keys((stale.data.error as { details: Record<string, unknown> }).details)).toContain('body')
  expect(Object.keys((stale.data.error as { details: Record<string, unknown> }).details)).not.toContain('bodyMd')
  const tooLarge = await tool('message_send', { conversationId: channel.conversationId, body: { format: 'markdown', value: 'x'.repeat(65537) } })
  expect(code(tooLarge)).toBe('body_too_large')
})

test('marking the whole Inbox read on the Web reaches the person\'s other open pages (inbox.changed), as it does over MCP', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  // Every socket the page opens, with what it received and whether it is still open: a change is told to the sockets that are
  // open and ready (`user.ready` is sent after the socket subscribed to changes), so the change is made while one is.
  const sockets: Array<{ url: string; frames: string[]; open: boolean }> = []
  page.on('websocket', (socket) => {
    const seen = { url: socket.url().replace(/\?.*/, ''), frames: [] as string[], open: true }
    sockets.push(seen)
    socket.on('framereceived', (frame) => { if (typeof frame.payload === 'string') seen.frames.push(frame.payload) })
    socket.on('close', () => { seen.open = false })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/inbox`)
  await expect(page.getByRole('main')).toBeVisible()
  const ready = () => sockets.filter((socket) => socket.open && socket.frames.some((payload) => payload.includes('"user.ready"')))
  await expect.poll(() => ready().length, { message: 'an open user socket that is ready' }).toBeGreaterThan(0)
  const seen = () => sockets.flatMap((socket) => socket.frames).filter((payload) => payload.includes('"inbox.changed"')).length
  const base = seen()
  const web = await http(request, 'POST', `/v1/workspaces/${workspaceId}/inbox/commands/read-all`, {})
  expect(web.status).toBe(200)
  await expect.poll(seen, { message: 'inbox.changed after the Web read-all' }).toBeGreaterThan(base).catch((error: Error) => {
    throw new Error(`${error.message}\nsockets: ${JSON.stringify(sockets)}`)
  })
  const afterWeb = seen()
  const viaMcp = await tool('inbox_read_all', { workspaceId })
  expect(viaMcp.isError).toBe(false)
  await expect.poll(seen, { message: 'inbox.changed after the MCP read-all' }).toBeGreaterThan(afterWeb)
})
