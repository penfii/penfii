import { randomUUID } from 'node:crypto'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import type { Client } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs } from '../support/api'
import { SdkOAuth, connectWithScopes } from '../support/mcpSdk'

// PFI-113 (side effects): the same write made on the Web and over MCP must leave the same traces: audit entries, notifications
// (the Inbox of a person who is mentioned or assigned), and the search index. Each write is made once from each side by the
// same person on the same kind of object, and what each left behind is read through the Web routes and compared:
//   - audit: the entries a write added (action, target kind, outcome); an MCP entry also says `via: mcp` and a Web one does not;
//   - Inbox of the mentioned person: the items a write added (kind), Bravo's own view;
//   - search: the text is found by the Web search and by the MCP search tool after the index catches up.
// Left behind: `e2e-effects-*` Projects, Channels, Tickets, comments and messages, and Bravo's Inbox items for them.

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
test.describe.configure({ mode: 'serial' })

const SCOPES = ['workspace:read', 'project:read', 'project:write', 'ticket:read', 'ticket:write', 'conversation:read', 'conversation:write', 'doc:read', 'doc:write', 'member:read', 'search:read', 'member:write']
const HEADERS = { 'x-penfii-client': '1' }

type Result = { isError: boolean; data: Record<string, any> }
let mcp: { client: Client; provider: SdkOAuth }
let alpha: APIRequestContext
let bravo: APIRequestContext
let workspaceId: string
let bravoId: string

test.beforeAll(async ({ browser, playwright }) => {
  const provider = new SdkOAuth('e2e-sdk-effects', SCOPES.join(' '))
  mcp = { client: (await connectWithScopes(browser, accountA.email, provider, SCOPES)).client, provider }
  const base = { baseURL: process.env.E2E_BASE_URL }
  alpha = await playwright.request.newContext(base)
  workspaceId = await (await apiAs(alpha, accountA.email)).workspaceId()
  bravo = await playwrightRequest.newContext(base)
  bravoId = (await (await apiAs(bravo, accountB.email)).me()).id
})
test.afterAll(async () => {
  await mcp?.client.close()
  await alpha?.dispose()
  await bravo?.dispose()
})

async function tool(name: string, args: Record<string, unknown>): Promise<Result> {
  const result = await mcp.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text?: string }> }
  const data = result.structuredContent ?? (result.content[0]?.text ? JSON.parse(result.content[0].text) as Record<string, any> : {})
  return { isError: Boolean(result.isError), data }
}
async function http(who: APIRequestContext, method: 'GET' | 'POST' | 'PUT', path: string, data?: unknown) {
  const response = await who.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : {}) as Record<string, any> }
}

type AuditRow = { id: string; action: string; targetKind: string | null; outcome: string; via?: string | null }
const auditNow = async () => ((await http(alpha, 'GET', `/v1/workspaces/${workspaceId}/audit?limit=50`)).body.items ?? []) as AuditRow[]
const inboxNow = async () => ((await http(bravo, 'GET', `/v1/workspaces/${workspaceId}/inbox?limit=50`)).body.items ?? []) as Array<{ id: string; kind?: string; type?: string; reason?: string }>

/**
 * Runs `write` and returns what it added to the audit log and to Bravo's Inbox. The event consumers write Inbox items a moment
 * after the write, so the answer is taken once at least `inbox` items have arrived and nothing changed for two reads in a row.
 */
async function traced(write: () => Promise<void>, inbox: number) {
  const auditBefore = new Set((await auditNow()).map((row) => row.id))
  const inboxBefore = new Set((await inboxNow()).map((item) => item.id))
  await write()
  let added: AuditRow[] = []
  let items: Array<{ id: string; kind?: string; type?: string; reason?: string }> = []
  let last = ''
  let stable = 0
  await expect.poll(async () => {
    added = (await auditNow()).filter((row) => !auditBefore.has(row.id))
    items = (await inboxNow()).filter((item) => !inboxBefore.has(item.id))
    const signature = JSON.stringify([added.map((row) => row.id), items.map((item) => item.id)])
    stable = signature === last ? stable + 1 : 0
    last = signature
    return items.length >= inbox && stable >= 2
  }, { message: `the traces of the write settle (${inbox} Inbox item(s) expected)`, intervals: [500, 500, 1000], timeout: 40_000 }).toBe(true)
  return {
    audit: added.map((row) => `${row.action}|${row.targetKind}|${row.outcome}`).sort(),
    via: added.map((row) => row.via ?? null),
    inbox: items.map((item) => item.kind ?? item.type ?? item.reason ?? 'item').sort(),
  }
}

async function foundBy(query: string): Promise<{ web: boolean; mcp: boolean }> {
  let web = false
  let viaMcp = false
  await expect.poll(async () => {
    web = JSON.stringify((await http(alpha, 'GET', `/v1/workspaces/${workspaceId}/search?q=${encodeURIComponent(query)}&limit=20`)).body.results ?? []).includes(query) || JSON.stringify((await http(alpha, 'GET', `/v1/workspaces/${workspaceId}/search?q=${encodeURIComponent(query)}&limit=20`)).body).includes(query)
    viaMcp = JSON.stringify((await tool('search', { workspaceId, query, limit: 20 })).data).includes(query)
    return web && viaMcp
  }, { message: `"${query}" is found by the Web search and by the MCP search tool`, timeout: 60_000, intervals: [1000, 2000] }).toBe(true)
  return { web, mcp: viaMcp }
}

test('a Doc comment that mentions a person leaves the same audit entries, the same Inbox item and the same search hit from the Web and from MCP', async () => {
  // (A Ticket comment does not notify a mentioned person, on either side: CONTRACT 5.4, server/tests/integration/api/markdown_integrity.rs.)
  const page = await http(alpha, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `e2e-effects-doc-${randomUUID().slice(0, 6)}`, visibility: 'WORKSPACE' })
  expect(page.status, JSON.stringify(page.body)).toBeLessThan(300)
  const docId = page.body.id as string
  const mention = `[@](penfii:user/${bravoId})`
  const webWord = `webword${randomUUID().slice(0, 8)}`
  const mcpWord = `mcpword${randomUUID().slice(0, 8)}`

  const web = await traced(async () => {
    const sent = await http(alpha, 'POST', `/v1/docs/${docId}/comments`, { bodyMd: `${mention} ${webWord}` })
    expect(sent.status, JSON.stringify(sent.body)).toBe(201)
  }, 1)
  const viaMcp = await traced(async () => {
    const sent = await tool('doc_comment_create', { docId, body: { format: 'markdown', value: `${mention} ${mcpWord}` } })
    expect(sent.isError, JSON.stringify(sent.data)).toBe(false)
  }, 1)
  test.info().annotations.push({ type: 'effects-comment', description: JSON.stringify({ web, mcp: viaMcp }) })
  console.log('EFFECTS doc comment', JSON.stringify({ web, mcp: viaMcp }))
  expect(viaMcp.audit, 'the same audit entries (action, target, outcome)').toEqual(web.audit)
  expect(viaMcp.inbox, 'the mentioned person gets the same Inbox item').toEqual(web.inbox)
  expect(web.inbox.length, 'and it is one item').toBe(1)
  expect(web.via.every((via) => !via), 'the Web entries carry no MCP client').toBe(true)
  expect(viaMcp.via.some((via) => via) || viaMcp.audit.length === 0, 'an MCP entry names the client').toBe(true)
  await foundBy(webWord)
  await foundBy(mcpWord)
})

test('a channel message that mentions a person leaves the same audit entries, the same Inbox item and the same search hit', async () => {
  const api = await apiAs(alpha, accountA.email)
  const room = await api.createChannel(workspaceId, `e2e-effects-${randomUUID().slice(0, 6)}`)
  const joined = await http(bravo, 'POST', `/v1/channels/${room.id}/join`, {})
  expect(joined.status, JSON.stringify(joined.body)).toBeLessThan(300)
  const mention = `[@](penfii:user/${bravoId})`
  const webWord = `webmsg${randomUUID().slice(0, 8)}`
  const mcpWord = `mcpmsg${randomUUID().slice(0, 8)}`
  const web = await traced(async () => {
    const sent = await http(alpha, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd: `${mention} ${webWord}` })
    expect(sent.status, JSON.stringify(sent.body)).toBe(201)
  }, 1)
  const viaMcp = await traced(async () => {
    const sent = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: `${mention} ${mcpWord}` } })
    expect(sent.isError, JSON.stringify(sent.data)).toBe(false)
  }, 1)
  console.log('EFFECTS message', JSON.stringify({ web, mcp: viaMcp }))
  expect(viaMcp.audit).toEqual(web.audit)
  expect(viaMcp.inbox).toEqual(web.inbox)
  expect(web.inbox.length).toBe(1)
  await foundBy(webWord)
  await foundBy(mcpWord)
})

test('creating a Ticket assigned to a person, and creating a Doc, leave the same audit entries, notifications and search hits', async () => {
  const api = await apiAs(alpha, accountA.email)
  const project = await api.createProject(workspaceId, `e2e-effects-${randomUUID().slice(0, 6)}`)
  expect((await http(alpha, 'PUT', `/v1/projects/${project.id}/grants/${bravoId}`, { role: 'EDITOR' })).status).toBeLessThan(300)
  const webTitle = `webticket${randomUUID().slice(0, 8)}`
  const mcpTitle = `mcpticket${randomUUID().slice(0, 8)}`
  const web = await traced(async () => {
    const made = await http(alpha, 'POST', `/v1/projects/${project.id}/tickets`, { title: webTitle, hierarchyKind: 'TASK', assigneeId: bravoId })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
  }, 1)
  const viaMcp = await traced(async () => {
    const made = await tool('ticket_create', { projectId: project.id, title: mcpTitle, assigneeId: bravoId })
    expect(made.isError, JSON.stringify(made.data)).toBe(false)
  }, 1)
  console.log('EFFECTS ticket', JSON.stringify({ web, mcp: viaMcp }))
  expect(viaMcp.audit).toEqual(web.audit)
  expect(viaMcp.inbox, 'the assignee is told the same way').toEqual(web.inbox)
  await foundBy(webTitle)
  await foundBy(mcpTitle)

  const webDoc = `webdoc${randomUUID().slice(0, 8)}`
  const mcpDoc = `mcpdoc${randomUUID().slice(0, 8)}`
  const docWeb = await traced(async () => {
    const made = await http(alpha, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: webDoc, visibility: 'WORKSPACE', contentMd: `body ${webDoc}` })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
  }, 0)
  const docMcp = await traced(async () => {
    const made = await tool('doc_create', { workspaceId, title: mcpDoc, visibility: 'WORKSPACE', content: { format: 'markdown', value: `body ${mcpDoc}` } })
    expect(made.isError, JSON.stringify(made.data)).toBe(false)
  }, 0)
  console.log('EFFECTS doc', JSON.stringify({ web: docWeb, mcp: docMcp }))
  expect(docMcp.audit).toEqual(docWeb.audit)
  expect(docMcp.inbox).toEqual(docWeb.inbox)
  await foundBy(webDoc)
  await foundBy(mcpDoc)
})

test('an invitation (an audited action) leaves the same audit entry from the Web and from MCP, the MCP one naming its client', async () => {
  // Ordinary content writes are not audited on either side (the lists above are empty on both); administrative ones are.
  const tag = randomUUID().slice(0, 8)
  const web = await traced(async () => {
    const made = await http(alpha, 'POST', `/v1/workspaces/${workspaceId}/invitations`, { email: `e2e-effects-web-${tag}@example.test`, role: 'MEMBER' })
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300)
  }, 0)
  const viaMcp = await traced(async () => {
    const made = await tool('invitation_create', { workspaceId, email: `e2e-effects-mcp-${tag}@example.test` })
    expect(made.isError, JSON.stringify(made.data)).toBe(false)
  }, 0)
  console.log('EFFECTS invitation', JSON.stringify({ web, mcp: viaMcp }))
  expect(web.audit.length, 'the Web invitation is audited').toBeGreaterThan(0)
  expect(viaMcp.audit, 'the same audit entries (action, target, outcome)').toEqual(web.audit)
  expect(web.via.every((via) => !via), 'the Web entry carries no MCP client').toBe(true)
  expect(viaMcp.via.every((via) => Boolean(via)), 'the MCP entry names the client').toBe(true)
})
