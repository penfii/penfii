import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import type { Client } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs } from '../support/api'
import { SdkOAuth, connectWithScopes } from '../support/mcpSdk'

// PFI-113: every case of contracts/markdown-fixtures/write.json (the 30 write contract cases) through the real product: the
// Web side is the HTTP route the web app calls, the MCP side is the official SDK client. A case with a surface on both sides
// runs on both and the two answers are compared; a case that belongs to one surface (a webhook post, the retired HTTP body
// field) is run there and read back through the other. A case id with no entry below fails the spec, so a new fixture
// cannot be added without being run here. Left behind on the stack: `e2e-fix-*` Projects, Channels, Docs and Webhooks.

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')

const SCOPES = ['workspace:read', 'member:read', 'ticket:read', 'ticket:write', 'project:read', 'project:write', 'doc:read', 'doc:write', 'conversation:read', 'conversation:write', 'file:read', 'file:write', 'personal:read']
const HEADERS = { 'x-penfii-client': '1' }
const FIXTURES = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../contracts/markdown-fixtures/write.json', import.meta.url)), 'utf8')) as { cases: Array<{ id: string; request: Record<string, any>; expect: Record<string, any> }> }

type Result = { isError: boolean; data: Record<string, any> }
let mcp: { client: Client; provider: SdkOAuth }
let api: Awaited<ReturnType<typeof apiAs>>
let workspaceId: string
let projectId: string
let ticketId: string
let alphaRequest: APIRequestContext
let bravoRequest: APIRequestContext
let bravoId: string

test.beforeAll(async ({ browser, playwright }) => {
  const provider = new SdkOAuth('e2e-sdk-fixtures', SCOPES.join(' '))
  mcp = { client: (await connectWithScopes(browser, accountA.email, provider, SCOPES)).client, provider }
  const base = { baseURL: process.env.E2E_BASE_URL }
  alphaRequest = await playwright.request.newContext(base)
  api = await apiAs(alphaRequest, accountA.email)
  workspaceId = await api.workspaceId()
  projectId = (await api.createProject(workspaceId, `e2e-fix-${randomUUID().slice(0, 6)}`)).id
  ticketId = (await api.createTicket(projectId, 'fixtures')).id
  bravoRequest = await playwrightRequest.newContext(base)
  const bravo = await apiAs(bravoRequest, accountB.email)
  bravoId = (await bravo.me()).id
})
test.afterAll(async () => {
  await mcp?.client.close()
  await alphaRequest?.dispose()
  await bravoRequest?.dispose()
})

async function tool(name: string, args: Record<string, unknown>): Promise<Result> {
  const result = await mcp.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text?: string }> }
  const data = result.structuredContent ?? (result.content[0]?.text ? JSON.parse(result.content[0].text) as Record<string, any> : {})
  return { isError: Boolean(result.isError), data }
}
const code = (result: Result) => (result.data.error as { code?: string } | undefined)?.code

async function http(request: APIRequestContext, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: unknown, key: string = randomUUID()) {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': key }, data })
  const text = await response.text()
  let body: any = {}
  try { body = text ? JSON.parse(text) : {} } catch { body = { raw: text } }
  return { status: response.status(), body }
}

const messagesWeb = async (request: APIRequestContext, conversationId: string) => (await http(request, 'GET', `/v1/conversations/${conversationId}/messages`)).body as Array<{ id: string; bodyMd?: string; deleted?: boolean; version: number }>
const messagesMcp = async (conversationId: string) => (await tool('message_list', { conversationId })).data.messages as Array<{ id: string; body?: string; deleted?: boolean; version: number }>
const commentsMcp = async () => (await tool('ticket_comments_list', { ticketId })).data.comments as Array<{ id: string; body: string }>
const commentsWeb = async (request: APIRequestContext) => {
  const list = await http(request, 'GET', `/v1/tickets/${ticketId}/comments`)
  return (list.body.items ?? list.body.comments ?? list.body) as Array<{ bodyMd: string }>
}
const freshChannel = async () => api.createChannel(workspaceId, `e2e-fix-${randomUUID().slice(0, 6)}`)

async function uploadWeb(request: APIRequestContext, name: string, bytes: Buffer): Promise<string> {
  const made = await http(request, 'POST', `/v1/workspaces/${workspaceId}/files`, { filename: name, byteSize: bytes.length })
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  const put = await request.fetch(`/v1/files/${made.body.id}/content`, { method: 'PUT', headers: { ...HEADERS, 'content-type': 'application/octet-stream' }, data: bytes })
  expect(put.status()).toBe(200)
  return made.body.id as string
}

type Case = (request: APIRequestContext, fixture: { request: Record<string, any>; expect: Record<string, any> }) => Promise<void>

/** A message write refused on both sides with the same reason, leaving nothing in the conversation. */
async function bothRefuseMessage(request: APIRequestContext, bodyMd: string, webStatus: number, webCode: string, mcpExpected: string) {
  const room = await freshChannel()
  const web = await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd })
  expect(web.status, JSON.stringify(web.body)).toBe(webStatus)
  expect(web.body.code).toBe(webCode)
  const viaMcp = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: bodyMd } })
  expect(viaMcp.isError, JSON.stringify(viaMcp.data).slice(0, 300)).toBe(true)
  expect(code(viaMcp)).toBe(mcpExpected)
  expect(await messagesWeb(request, room.conversationId), 'nothing stored').toEqual([])
  expect(await messagesMcp(room.conversationId), 'nothing stored').toEqual([])
}

const CASES: Record<string, Case> = {
  'message-empty-no-files': (request, f) => bothRefuseMessage(request, f.request.body, 422, f.expect.code, f.expect.code),
  'message-blank-no-files': (request, f) => bothRefuseMessage(request, f.request.body, 422, f.expect.code, f.expect.code),
  'message-blank-with-file': (request, f) => filesOnlyMessage(request, f.request.body, f.expect.storedBody),
  'message-empty-with-file': (request, f) => filesOnlyMessage(request, f.request.body, f.expect.storedBody),

  'ticket-description-empty': async (request) => {
    const web = await http(request, 'POST', `/v1/projects/${projectId}/tickets`, { title: 'empty description web', hierarchyKind: 'TASK', descriptionMd: '', fileIds: [] })
    expect(web.status, JSON.stringify(web.body)).toBe(201)
    const viaMcp = await tool('ticket_create', { projectId, title: 'empty description mcp', description: { format: 'markdown', value: '' } })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data)).toBe(false)
    for (const id of [web.body.id, viaMcp.data.id]) {
      expect((await http(request, 'GET', `/v1/tickets/${id}`)).body.descriptionMd).toBe('')
      expect((await tool('ticket_get', { ticketId: id })).data.description).toBe('')
    }
  },
  'doc-content-empty': async (request) => {
    const web = await http(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `e2e-fix-empty-web-${randomUUID().slice(0, 4)}`, visibility: 'WORKSPACE', contentMd: '' })
    expect(web.status, JSON.stringify(web.body)).toBe(201)
    const viaMcp = await tool('doc_create', { workspaceId, title: `e2e-fix-empty-mcp-${randomUUID().slice(0, 4)}`, content: { format: 'markdown', value: '' } })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data)).toBe(false)
    for (const id of [web.body.id, viaMcp.data.id]) {
      expect((await api.doc(id)).contentMd).toBe('')
      expect((await tool('doc_get', { docId: id })).data.content).toBe('')
    }
  },
  'nul-char': async (request, f) => {
    await bothRefuseMessage(request, f.request.body, 422, f.expect.code, f.expect.code)
    const web = await http(request, 'POST', `/v1/tickets/${ticketId}/comments`, { bodyMd: f.request.body })
    const viaMcp = await tool('ticket_comment', { ticketId, body: { format: 'markdown', value: f.request.body } })
    expect([web.body.code, code(viaMcp)]).toEqual([f.expect.code, f.expect.code])
  },
  'crlf-kept': (request, f) => commentBothWays(request, f.request.body, f.expect.storedBody),
  'no-trim': (request, f) => commentBothWays(request, f.request.body, f.expect.storedBody),
  'unsupported-syntax-kept': async (request, f) => {
    const doc = await api.createDoc(workspaceId, `e2e-fix-doc-${randomUUID().slice(0, 6)}`)
    const web = await http(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: doc.revisionNo, title: 'unsupported', contentMd: f.request.content })
    expect(web.status, JSON.stringify(web.body)).toBe(200)
    const read = await tool('doc_get', { docId: doc.id })
    expect(read.data.content).toBe(f.expect.storedBody)
    const viaMcp = await tool('doc_save', { docId: doc.id, expectedRevision: read.data.revisionNo, content: { format: 'markdown', value: f.request.content }, response: 'summary' })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data)).toBe(false)
    expect((await api.doc(doc.id)).contentMd).toBe(f.expect.storedBody)
  },
  // The fixtures set a limit of 8 bytes; the stack's limit is the configured one (65,536), so the same two cases are run at it:
  // 21,845 x 3 bytes + 1 = 65,536 is accepted, one more 3-byte character is not (the limit counts UTF-8 bytes, not characters).
  'limit-counts-utf8-bytes': async (request) => {
    const over = '한'.repeat(21846)
    await bothRefuseMessage(request, over, 422, 'body_too_large', 'body_too_large')
  },
  'limit-exact': async (request) => {
    const exact = `${'한'.repeat(21845)}a`
    expect(Buffer.byteLength(exact)).toBe(65536)
    const room = await freshChannel()
    expect((await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd: exact })).status).toBe(201)
    const viaMcp = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: exact } })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data).slice(0, 300)).toBe(false)
    expect((await messagesMcp(room.conversationId)).map((m) => m.body)).toEqual([exact, exact])
  },
  'http-legacy-object-body': async (request, f) => {
    const room = await freshChannel()
    const web = await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, f.request)
    expect(web.status, JSON.stringify(web.body)).toBe(f.expect.status)
    expect(web.body.code).toBe(f.expect.code)
    expect(web.body.field ?? web.body.details?.field).toBe(f.expect.field)
    const viaMcp = await tool('message_send', { conversationId: room.conversationId, body: f.request.body })
    expect(code(viaMcp), 'MCP refuses the document object the same way, with its own code').toBe('content_format_required')
    expect(await messagesMcp(room.conversationId)).toEqual([])
  },
  'mcp-bare-string-refused': async (_request, f) => {
    const before = (await commentsMcp()).length
    const viaMcp = await tool('ticket_comment', { ticketId, body: f.request.body })
    expect(code(viaMcp)).toBe(f.expect.code)
    expect((viaMcp.data.error as { hint: string }).hint).toBe(f.expect.hint)
    expect((await commentsMcp()).length).toBe(before)
  },
  'mcp-plain-is-literal': async (request, f) => {
    const viaMcp = await tool('ticket_comment', { ticketId, body: f.request.body })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data)).toBe(false)
    expect(viaMcp.data.body).toBe(f.expect.storedBody)
    expect((await commentsWeb(request)).map((c) => c.bodyMd)).toContain(f.expect.storedBody)
  },
  'mcp-markdown-exact': async (request, f) => {
    const viaMcp = await tool('ticket_comment', { ticketId, body: f.request.body })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data)).toBe(false)
    expect(viaMcp.data.body).toBe(f.expect.storedBody)
    expect((await commentsWeb(request)).map((c) => c.bodyMd)).toContain(f.expect.storedBody)
  },
  // Accepted with a warning during v0.6, refused from v0.7.0 on (PFI-197): nothing is written.
  'mcp-richtext-removed': async (_request, f) => {
    const before = (await commentsMcp()).length
    const viaMcp = await tool('ticket_comment', { ticketId, body: f.request.body })
    expect(code(viaMcp)).toBe(f.expect.code)
    expect((viaMcp.data.error as { hint: string }).hint).toBe(f.expect.hint)
    expect((await commentsMcp()).length).toBe(before)
  },
  'webhook-default-is-literal': async (request, f) => webhookPost(request, f.request, f.expect.storedBody),
  'webhook-markdown-opt-in': async (request, f) => webhookPost(request, f.request, f.expect.storedBody),
  'webhook-markdown-mention-link': async (request, f) => webhookPost(request, f.request, f.request.text),
  'delete-message-tombstone': async (request) => {
    // Written on the Web and deleted over MCP, then written over MCP and deleted on the Web: the other side reads a tombstone.
    const room = await freshChannel()
    const web = await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd: 'to be deleted by MCP' })
    const removed = await tool('message_delete', { messageId: web.body.id })
    expect(removed.isError, JSON.stringify(removed.data)).toBe(false)
    const asWeb = (await messagesWeb(request, room.conversationId)).find((m) => m.id === web.body.id)!
    expect(asWeb.deleted).toBe(true)
    expect(asWeb.bodyMd ?? '').toBe('')
    const sent = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: 'to be deleted on the Web' } })
    const gone = await http(request, 'DELETE', `/v1/messages/${sent.data.id}`)
    expect(gone.status, JSON.stringify(gone.body)).toBeLessThan(300)
    const asMcp = (await messagesMcp(room.conversationId)).find((m) => m.id === sent.data.id)!
    expect(asMcp.deleted).toBe(true)
    expect(asMcp.body ?? '').toBe('')
    const history = (await tool('message_history', { messageId: sent.data.id })).data
    expect(JSON.stringify(history), 'the edit history keeps the text').toContain('to be deleted on the Web')
  },
  'doc-text-edit-ambiguous': (request, f) => textEdit(request, f.request, f.expect),
  'doc-text-edit-miss': (request, f) => textEdit(request, f.request, f.expect),
  'doc-text-edit-conflict': (request, f) => textEdit(request, f.request, f.expect),
  'doc-text-edit-sequence': (request, f) => textEdit(request, f.request, f.expect),
  'file-not-attached': async (request, f) => {
    const web = await http(request, 'POST', `/v1/tickets/${ticketId}/comments`, { bodyMd: f.request.body, fileIds: [] })
    expect(web.status, JSON.stringify(web.body)).toBe(f.expect.status)
    expect(web.body.code).toBe(f.expect.code)
    const viaMcp = await tool('ticket_comment', { ticketId, body: { format: 'markdown', value: f.request.body } })
    expect(code(viaMcp)).toBe(f.expect.code)
  },
  'mention-of-user-who-cannot-read': async (request, f) => {
    // A private channel only Alpha is in; Bravo is a person of the Workspace who cannot read it.
    const room = await api.createChannel(workspaceId, `e2e-fix-private-${randomUUID().slice(0, 6)}`, 'PRIVATE')
    const body = `[@](penfii:user/${bravoId})`
    const inbox = async () => ((await http(bravoRequest, 'GET', `/v1/workspaces/${workspaceId}/inbox`)).body.items ?? []).length as number
    const before = await inbox()
    const web = await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd: body })
    expect(web.status, JSON.stringify(web.body)).toBe(f.expect.status)
    const viaMcp = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: body } })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data).slice(0, 300)).toBe(false)
    expect((await messagesMcp(room.conversationId)).map((m) => m.body)).toEqual([body, body])
    expect((await messagesWeb(request, room.conversationId)).map((m) => m.bodyMd)).toEqual([body, body])
    expect(await inbox(), 'Bravo cannot read the channel, so neither write notified them').toBe(before)
  },
  'mention-of-nonmember-unknown-user': async (request, f) => {
    const room = await freshChannel()
    const body = f.request.body as string
    const web = await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd: body })
    expect(web.status, JSON.stringify(web.body)).toBe(f.expect.status)
    expect(web.body.code).toBe(f.expect.code)
    const viaMcp = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: body } })
    expect(code(viaMcp), 'the generic validation failure, as MCP names it').toBe('invalid_arguments')
    expect(await messagesMcp(room.conversationId)).toEqual([])
  },
  'idempotent-replay': async (request, f) => {
    const room = await freshChannel()
    const key = `fix-${randomUUID().slice(0, 8)}`
    const path = `/v1/conversations/${room.conversationId}/messages`
    const first = await http(request, 'POST', path, { bodyMd: f.request.body }, key)
    const again = await http(request, 'POST', path, { bodyMd: f.request.body }, key)
    expect([first.status, again.status]).toEqual([f.expect.status, f.expect.replay.status])
    expect(again.body.id).toBe(first.body.id)
    const other = await http(request, 'POST', path, { bodyMd: `${f.request.body}b` }, key)
    expect(other.body.code).toBe('idempotency_conflict')
    const mcpKey = `fix-mcp-${randomUUID().slice(0, 8)}`
    const args = { conversationId: room.conversationId, body: { format: 'markdown', value: f.request.body }, idempotencyKey: mcpKey }
    const one = await tool('message_send', args)
    const two = await tool('message_send', args)
    expect(two.data.id).toBe(one.data.id)
    const clash = await tool('message_send', { ...args, body: { format: 'markdown', value: `${f.request.body}b` } })
    expect(code(clash)).toBe('idempotency_conflict')
    expect(await messagesWeb(request, room.conversationId), 'two messages: one per interface').toHaveLength(2)
  },
  'penfii-autolink': async (request, f) => {
    await bothRefuseMessage(request, f.request.body, f.expect.status, f.expect.code, f.expect.code)
    const web = await http(request, 'POST', `/v1/tickets/${ticketId}/comments`, { bodyMd: f.request.body })
    const viaMcp = await tool('ticket_comment', { ticketId, body: { format: 'markdown', value: f.request.body } })
    expect([web.body.code, code(viaMcp)]).toEqual([f.expect.code, f.expect.code])
  },
}

async function commentBothWays(request: APIRequestContext, text: string, stored: string) {
  const webComment = await http(request, 'POST', `/v1/tickets/${ticketId}/comments`, { bodyMd: text })
  expect(webComment.status, JSON.stringify(webComment.body)).toBe(201)
  expect(webComment.body.bodyMd).toBe(stored)
  const viaMcp = await tool('ticket_comment', { ticketId, body: { format: 'markdown', value: text } })
  expect(viaMcp.isError, JSON.stringify(viaMcp.data)).toBe(false)
  expect(viaMcp.data.body).toBe(stored)
  expect((await commentsMcp()).filter((c) => c.body === stored).length).toBeGreaterThanOrEqual(2)
  expect((await commentsWeb(request)).filter((c) => c.bodyMd === stored).length).toBeGreaterThanOrEqual(2)
}

async function filesOnlyMessage(request: APIRequestContext, text: string, stored: string) {
  const room = await freshChannel()
  const webFile = await uploadWeb(request, `e2e-fix-${randomUUID().slice(0, 4)}.txt`, Buffer.from('web file'))
  const web = await http(request, 'POST', `/v1/conversations/${room.conversationId}/messages`, { bodyMd: text, fileIds: [webFile] })
  expect(web.status, JSON.stringify(web.body)).toBe(201)
  const mcpFile = await tool('file_create_small', { workspaceId, filename: `e2e-fix-${randomUUID().slice(0, 4)}.txt`, contentBase64: Buffer.from('mcp file').toString('base64') })
  const viaMcp = await tool('message_send', { conversationId: room.conversationId, body: { format: 'markdown', value: text }, fileIds: [mcpFile.data.id] })
  expect(viaMcp.isError, JSON.stringify(viaMcp.data).slice(0, 300)).toBe(false)
  expect((await messagesMcp(room.conversationId)).map((m) => m.body)).toEqual([stored, stored])
  expect((await messagesWeb(request, room.conversationId)).map((m) => m.bodyMd)).toEqual([stored, stored])
}

async function webhookPost(request: APIRequestContext, post: Record<string, any>, stored: string) {
  const room = await freshChannel()
  const made = await http(request, 'POST', `/v1/channels/${room.id}/webhooks`, { name: `fix-${randomUUID().slice(0, 4)}`, authMode: 'URL_SECRET', displayName: 'Fixture Bot' })
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  const anonymous = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
  try {
    const posted = await anonymous.post(`/v1/hooks/${made.body.secret}`, { data: post, headers: { 'content-type': 'application/json' } })
    expect(posted.status(), await posted.text()).toBe(201)
  } finally {
    await anonymous.dispose()
  }
  expect((await messagesMcp(room.conversationId)).map((m) => m.body), 'MCP reads what the webhook stored').toEqual([stored])
  expect((await messagesWeb(request, room.conversationId)).map((m) => m.bodyMd)).toEqual([stored])
}

async function textEdit(request: APIRequestContext, ask: Record<string, any>, want: Record<string, any>) {
  const doc = await api.createDoc(workspaceId, `e2e-fix-edit-${randomUUID().slice(0, 6)}`)
  const saved = await http(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: doc.revisionNo, title: 'edit', contentMd: ask.currentText })
  expect(saved.status, JSON.stringify(saved.body)).toBe(200)
  const revision = (await api.doc(doc.id)).revisionNo
  // `expectedRevision` is stale when the fixture says the Doc has moved on.
  const expectedRevision = ask.currentRevision && ask.expectedRevision < ask.currentRevision ? revision - 1 : revision
  const answer = await tool('doc_text_edit', { docId: doc.id, expectedRevision, edits: ask.edits })
  if (want.code) {
    expect(answer.isError, JSON.stringify(answer.data).slice(0, 300)).toBe(true)
    expect(code(answer)).toBe(want.code)
    const after = await api.doc(doc.id)
    expect(after.contentMd, 'nothing was saved').toBe(ask.currentText)
    expect(after.revisionNo).toBe(revision)
  } else {
    expect(answer.isError, JSON.stringify(answer.data).slice(0, 300)).toBe(false)
    expect((await api.doc(doc.id)).contentMd, 'the Web reads the edited text').toBe(want.storedBody)
  }
}

test('every case of the write fixtures has an entry here', () => {
  expect(FIXTURES.cases.map((c) => c.id).sort()).toEqual(Object.keys(CASES).sort())
  expect(FIXTURES.cases).toHaveLength(30)
})

for (const fixture of FIXTURES.cases) {
  test(`fixture ${fixture.id}`, async () => {
    await CASES[fixture.id]!(alphaRequest, fixture)
  })
}
