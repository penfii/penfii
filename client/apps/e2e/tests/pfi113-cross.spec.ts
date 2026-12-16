import { randomUUID } from 'node:crypto'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import type { Client } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { SdkOAuth, connectWithScopes } from '../support/mcpSdk'

// PFI-113: Web and MCP take turns on the same Tickets, comments, messages and Docs. The Web side is what the web app sends
// (the HTTP routes with their `*Md` fields) and what its pages show; the MCP side is the official SDK client with a consent
// made in the real consent page. Representative sources from contracts/markdown-fixtures are compared byte for byte in every
// direction; refusals must name the same code on both sides and leave nothing behind; a permission change must stop MCP and
// show in the open page. Left behind on the stack: `e2e-cross-*` Projects, Channels and Docs (the tokens are revoked at the end).

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
test.describe.configure({ mode: 'serial' })

const SCOPES = ['workspace:read', 'ticket:read', 'ticket:write', 'doc:read', 'doc:write', 'conversation:read', 'conversation:write', 'project:read', 'project:write', 'member:read']
const HEADERS = { 'x-penfii-client': '1' }

type Result = { isError: boolean; data: Record<string, any> }

let alpha: { client: Client; provider: SdkOAuth }
test.beforeAll(async ({ browser }) => {
  const provider = new SdkOAuth('e2e-sdk-client', SCOPES.join(' '))
  alpha = { client: (await connectWithScopes(browser, accountA.email, provider, SCOPES)).client, provider }
})
test.afterAll(async () => {
  await alpha?.client.close()
})

async function tool(name: string, args: Record<string, unknown>, who = alpha): Promise<Result> {
  const result = await who.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text?: string }> }
  const data = result.structuredContent ?? (result.content[0]?.text ? JSON.parse(result.content[0].text) as Record<string, any> : {})
  return { isError: Boolean(result.isError), data }
}

/** The code of a refusal on either side: MCP puts it in `error.code`, HTTP in `code`. */
const mcpCode = (result: Result) => (result.data.error as { code?: string } | undefined)?.code

async function http(request: APIRequestContext, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: unknown, key: string = randomUUID()) {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': key }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : {}) as Record<string, any> }
}

// Sources from contracts/markdown-fixtures (write.json) and the table of PFI-109: what must come back exactly as it went in.
const SOURCES: Array<{ id: string; text: string }> = [
  { id: 'crlf-kept', text: 'a\r\nb\r\n' },
  { id: 'no-trim', text: '  x  \n\n' },
  { id: 'unsupported-syntax-kept', text: '<details>\n<summary>x</summary>\n\n$$a$$\n\n[^1]: n\n</details>\n' },
  { id: 'table-with-intentional-empty-last-row', text: '| Area | State |\n| --- | --- |\n| Docs | Checked |\n|  |  |\n\nafter\n' },
  { id: 'korean-emoji-markdown', text: '# 제목\n\n한글 🙂 **굵게** `코드`\n\n- 하나\n- 둘\n' },
]

test.describe('the same text, Web to MCP to Web', () => {
  for (const source of SOURCES) {
    test(`${source.id}: Ticket description, comment, message and Doc come back byte for byte in every direction`, async ({ request }) => {
      const api = await apiAs(request, accountA.email)
      const workspaceId = await api.workspaceId()
      const project = await api.createProject(workspaceId, `e2e-cross-${randomUUID().slice(0, 6)}`)

      // Ticket description: Web writes, MCP reads and writes it back, Web reads.
      const ticket = await api.createTicket(project.id, `cross ${source.id}`, source.text)
      const viaMcp = await tool('ticket_get', { ticketId: ticket.id })
      expect(viaMcp.data.format).toBe('markdown')
      expect(viaMcp.data.description, 'MCP reads what the Web wrote').toBe(source.text)
      const other = `${source.text}\nedited through MCP`
      const updated = await tool('ticket_update', { ticketId: ticket.id, expectedRevision: ticket.revisionNo, description: { format: 'markdown', value: other } })
      expect(updated.isError, JSON.stringify(updated.data)).toBe(false)
      const afterMcp = await api.ticket(ticket.id)
      expect(afterMcp.descriptionMd, 'the Web reads what MCP wrote').toBe(other)
      expect(afterMcp.revisionNo, 'one change, one revision').toBe(ticket.revisionNo + 1)
      const back = await api.updateTicket(ticket.id, afterMcp.revisionNo, source.text)
      expect(back.descriptionMd).toBe(source.text)
      expect((await tool('ticket_get', { ticketId: ticket.id })).data.description).toBe(source.text)

      // Comment: written by each side, read by the other.
      const webComment = await http(request, 'POST', `/v1/tickets/${ticket.id}/comments`, { bodyMd: source.text })
      expect(webComment.status, JSON.stringify(webComment.body)).toBeLessThan(300)
      const mcpComment = await tool('ticket_comment', { ticketId: ticket.id, body: { format: 'markdown', value: source.text } })
      expect(mcpComment.isError, JSON.stringify(mcpComment.data)).toBe(false)
      const comments = (await tool('ticket_comments_list', { ticketId: ticket.id })).data.comments as Array<{ id: string; body: string }>
      expect(comments.map((comment) => comment.body), 'MCP lists both comments exactly as written').toEqual([source.text, source.text])
      const webList = await http(request, 'GET', `/v1/tickets/${ticket.id}/comments`)
      const webBodies = ((webList.body.items ?? webList.body.comments ?? webList.body) as Array<{ bodyMd: string }>).map((comment) => comment.bodyMd)
      expect(webBodies).toEqual([source.text, source.text])

      // Message in a channel.
      const channel = await api.createChannel(workspaceId, `e2e-cross-${randomUUID().slice(0, 6)}`)
      const webMessage = await http(request, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: source.text })
      expect(webMessage.status, JSON.stringify(webMessage.body)).toBeLessThan(300)
      const mcpMessage = await tool('message_send', { conversationId: channel.conversationId, body: { format: 'markdown', value: source.text } })
      expect(mcpMessage.isError, JSON.stringify(mcpMessage.data)).toBe(false)
      const listed = (await tool('message_list', { conversationId: channel.conversationId })).data.messages as Array<{ body: string }>
      expect(listed.map((message) => message.body)).toEqual([source.text, source.text])
      const webMessages = ((await http(request, 'GET', `/v1/conversations/${channel.conversationId}/messages`)).body as unknown as Array<{ bodyMd: string }>).map((message) => message.bodyMd)
      expect(webMessages).toEqual([source.text, source.text])

      // Doc: Web saves, MCP saves another text, the Web sees it, MCP puts the first one back.
      const doc = await api.createDoc(workspaceId, `e2e-cross-doc-${randomUUID().slice(0, 6)}`)
      const saved = await http(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: doc.revisionNo, title: `e2e-cross-doc ${source.id}`, contentMd: source.text })
      expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300)
      const docOne = await tool('doc_get', { docId: doc.id })
      expect(docOne.data.content, 'MCP reads what the Web saved').toBe(source.text)
      const docSave = await tool('doc_save', { docId: doc.id, expectedRevision: docOne.data.revisionNo, content: { format: 'markdown', value: other }, response: 'summary' })
      expect(docSave.isError, JSON.stringify(docSave.data)).toBe(false)
      const docTwo = await api.doc(doc.id)
      expect(docTwo.contentMd, 'the Web reads what MCP saved').toBe(other)
      expect(docTwo.revisionNo).toBe(docOne.data.revisionNo + 1)
      const docBack = await tool('doc_save', { docId: doc.id, expectedRevision: docTwo.revisionNo, content: { format: 'markdown', value: source.text }, response: 'summary' })
      expect(docBack.isError, JSON.stringify(docBack.data)).toBe(false)
      expect((await api.doc(doc.id)).contentMd).toBe(source.text)
    })
  }

  test('plain text is stored escaped so it reads literally; a bare string is refused with nothing stored; the refusal is the same on both sides for a NUL and an empty message', async ({ request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-cross-${randomUUID().slice(0, 6)}`)
    const ticket = await api.createTicket(project.id, 'cross plain')
    const channel = await api.createChannel(workspaceId, `e2e-cross-${randomUUID().slice(0, 6)}`)

    const plain = await tool('ticket_comment', { ticketId: ticket.id, body: { format: 'plain', value: '*x* [a](b)' } })
    expect(plain.isError, JSON.stringify(plain.data)).toBe(false)
    expect(plain.data.body).toBe('\\*x\\* \\[a\\](b)')

    const count = async () => ((await tool('ticket_comments_list', { ticketId: ticket.id })).data.comments as unknown[]).length
    expect(await count()).toBe(1)
    const bare = await tool('ticket_comment', { ticketId: ticket.id, body: 'hello' })
    expect(bare.isError).toBe(true)
    expect(mcpCode(bare)).toBe('content_format_required')
    const nul = await tool('ticket_comment', { ticketId: ticket.id, body: { format: 'markdown', value: 'a\u0000b' } })
    expect(nul.isError).toBe(true)
    const webNul = await http(request, 'POST', `/v1/tickets/${ticket.id}/comments`, { bodyMd: 'a\u0000b' })
    expect(webNul.status).toBe(422)
    expect(mcpCode(nul), 'the same code on both sides').toBe(webNul.body.code)
    expect(webNul.body.code).toBe('body_invalid_character')
    expect(await count(), 'a refused write stores nothing').toBe(1)

    const blank = await tool('message_send', { conversationId: channel.conversationId, body: { format: 'markdown', value: '  \n\t' } })
    const webBlank = await http(request, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: '  \n\t' })
    expect(webBlank.status).toBe(422)
    expect(blank.isError).toBe(true)
    expect(mcpCode(blank)).toBe(webBlank.body.code)
    expect(webBlank.body.code).toBe('body_empty')
    expect((await tool('message_list', { conversationId: channel.conversationId })).data.messages).toEqual([])
  })
})

test.describe('permission changes across the two sides', () => {
  test('a person added to a private channel can write to it through MCP and the open page shows it; removing them stops MCP and writes nothing', async ({ page, request, browser }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `e2e-cross-${randomUUID().slice(0, 6)}`, 'PRIVATE')
    const bravoProvider = new SdkOAuth('e2e-sdk-client', SCOPES.join(' '))
    const bravo = { client: (await connectWithScopes(browser, accountB.email, bravoProvider, SCOPES)).client, provider: bravoProvider }
    try {
      // Bravo's own session in a context of its own: the `request` fixture carries Alpha's.
      const own = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
      const bravoId = await apiAs(own, accountB.email).then((bravoApi) => bravoApi.me()).then((me) => me.id).finally(() => own.dispose())
      const send = (text: string) => tool('message_send', { conversationId: channel.conversationId, body: { format: 'markdown', value: text } }, bravo)

      // Not a member: the channel does not exist for them, on MCP as on the web.
      const outside = await send('from bravo before')
      expect(outside.isError).toBe(true)
      expect(['not_found', 'forbidden']).toContain(mcpCode(outside))
      expect(((await tool('message_list', { conversationId: channel.conversationId })).data.messages as unknown[]).length).toBe(0)

      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
      await expect(page.getByRole('textbox').first()).toBeVisible()

      // Added on the web side: the next MCP write works and arrives in the open page without a reload.
      await api.addChannelMember(channel.id, bravoId)
      const first = await send('hello from **bravo** through MCP')
      expect(first.isError, JSON.stringify(first.data)).toBe(false)
      await expect(page.getByText('hello from')).toBeVisible()
      await expect(page.locator('strong', { hasText: 'bravo' }).first()).toBeVisible()

      // Removed: MCP is refused, nothing is stored, the open page shows nothing new.
      const removed = await http(request, 'DELETE', `/v1/channels/${channel.id}/members/${bravoId}`)
      expect(removed.status).toBeLessThan(300)
      const after = await send('from bravo after removal')
      expect(after.isError).toBe(true)
      expect(['not_found', 'forbidden']).toContain(mcpCode(after))
      const stored = ((await http(request, 'GET', `/v1/conversations/${channel.conversationId}/messages`)).body as unknown as Array<{ bodyMd: string }>).map((message) => message.bodyMd)
      expect(stored).toEqual(['hello from **bravo** through MCP'])
      await expect(page.getByText('from bravo after removal')).toHaveCount(0)
    } finally {
      await bravo.client.close()
    }
  })
})
