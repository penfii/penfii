import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import type { Client } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { SdkOAuth, connectWithScopes } from '../support/mcpSdk'

// PFI-113 criterion 7: representative file flows between the Web and MCP, with the bytes compared by SHA-256. A file sent by the Web
// is read by MCP (inline when small, by link when large, including a file attached to a message, which only the attachment
// routes could read before); a file sent by MCP is attached over MCP and downloaded by the Web; a transfer that does not finish
// cannot be attached on either side. Left behind: `e2e-files-*` Projects, Channels, Tickets and the files attached to them.

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
test.describe.configure({ mode: 'serial' })

const SCOPES = ['workspace:read', 'project:read', 'project:write', 'ticket:read', 'ticket:write', 'conversation:read', 'conversation:write', 'file:read', 'file:write']
const HEADERS = { 'x-penfii-client': '1' }
const sha = (bytes: Buffer | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

type Result = { isError: boolean; data: Record<string, any> }
let mcp: { client: Client; provider: SdkOAuth }
let alphaRequest: APIRequestContext

test.beforeAll(async ({ browser, playwright }) => {
  const provider = new SdkOAuth('e2e-sdk-files', SCOPES.join(' '))
  mcp = { client: (await connectWithScopes(browser, accountA.email, provider, SCOPES)).client, provider }
  alphaRequest = await playwright.request.newContext({ baseURL: process.env.E2E_BASE_URL })
  await apiAs(alphaRequest, accountA.email)
})
test.afterAll(async () => {
  await mcp?.client.close()
  await alphaRequest?.dispose()
})

async function tool(name: string, args: Record<string, unknown>): Promise<Result> {
  const result = await mcp.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text?: string }> }
  const data = result.structuredContent ?? (result.content[0]?.text ? JSON.parse(result.content[0].text) as Record<string, any> : {})
  return { isError: Boolean(result.isError), data }
}
const code = (result: Result) => (result.data.error as { code?: string } | undefined)?.code

async function http(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: unknown) {
  const response = await alphaRequest.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  let body: Record<string, any> = {}
  try { body = text ? JSON.parse(text) : {} } catch { body = { raw: text } }
  return { status: response.status(), body }
}
async function webUpload(workspaceId: string, name: string, bytes: Buffer): Promise<string> {
  const made = await http('POST', `/v1/workspaces/${workspaceId}/files`, { filename: name, byteSize: bytes.length })
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  const put = await alphaRequest.fetch(`/v1/files/${made.body.id}/content`, { method: 'PUT', headers: { ...HEADERS, 'content-type': 'application/octet-stream' }, data: bytes })
  expect(put.status()).toBe(200)
  return made.body.id as string
}
async function mcpUpload(workspaceId: string, name: string, bytes: Buffer): Promise<string> {
  const start = await tool('file_upload_start', { workspaceId, filename: name, byteSize: bytes.length })
  expect(start.isError, JSON.stringify(start.data)).toBe(false)
  const put = await fetch(start.data.uploadUrl, { method: 'PUT', headers: start.data.headers, body: new Uint8Array(bytes) })
  expect(put.status).toBe(200)
  expect((await tool('file_status', { fileId: start.data.id })).data.state).toBe('AVAILABLE')
  return start.data.id as string
}
async function byLink(fileId: string): Promise<Buffer> {
  const link = await tool('file_download_link', { fileId })
  expect(link.isError, JSON.stringify(link.data)).toBe(false)
  const response = await fetch(link.data.downloadUrl)
  expect(response.status).toBe(200)
  return Buffer.from(await response.arrayBuffer())
}

test('a file sent by the Web and attached to a message is read over MCP, inline when small and by link when large, byte for byte', async () => {
  const api = await apiAs(alphaRequest, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-files-${randomUUID().slice(0, 6)}`)
  const small = randomBytes(40_000)
  const large = randomBytes(1_500_000)
  const smallId = await webUpload(workspaceId, 'small.bin', small)
  const largeId = await webUpload(workspaceId, 'large.bin', large)
  const sent = await http('POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: 'two files', fileIds: [smallId, largeId] })
  expect(sent.status, JSON.stringify(sent.body)).toBe(201)

  // MCP lists the message with both attachments, with the ids it needs.
  const listed = (await tool('message_list', { conversationId: channel.conversationId })).data.messages as Array<{ id: string; attachments: Array<{ id: string; fileId: string; filename: string; byteSize: number }> }>
  const attachments = listed[0]!.attachments
  expect(attachments.map((a) => [a.filename, a.byteSize]).sort()).toEqual([['large.bin', large.length], ['small.bin', small.length]])
  const smallAttachment = attachments.find((a) => a.filename === 'small.bin')!
  const largeAttachment = attachments.find((a) => a.filename === 'large.bin')!

  // Small: inline, as base64. Large: the inline read says so and points at the link, which works for the attached file.
  const inline = await tool('attachment_download', { attachmentId: smallAttachment.id })
  expect(inline.isError, JSON.stringify(inline.data).slice(0, 300)).toBe(false)
  expect(sha(Buffer.from(inline.data.contentBase64, 'base64'))).toBe(sha(small))
  const tooLarge = await tool('attachment_download', { attachmentId: largeAttachment.id })
  expect(code(tooLarge)).toBe('file_too_large')
  expect(sha(await byLink(largeAttachment.fileId)), 'the link of an attached file delivers the same bytes').toBe(sha(large))
  expect(sha(await byLink(smallAttachment.fileId))).toBe(sha(small))

  // The Web's own attachment download gives the same bytes (the attachment route is what the web app opens).
  const web = await alphaRequest.fetch(`/v1/attachments/${largeAttachment.id}/content`, { headers: HEADERS })
  expect(sha(await web.body())).toBe(sha(large))
})

test('a file sent over MCP and attached to a Ticket is downloaded by the Web and shown on the Ticket page; a large Doc-free file keeps its hash', async ({ page }) => {
  const api = await apiAs(alphaRequest, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-files-${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, 'files ticket')
  const bytes = randomBytes(1_200_000)
  const name = `from-mcp-${randomUUID().slice(0, 4)}.bin`
  const fileId = await mcpUpload(workspaceId, name, bytes)
  const attached = await tool('ticket_attachment_add', { ticketId: ticket.id, fileId })
  expect(attached.isError, JSON.stringify(attached.data).slice(0, 300)).toBe(false)
  const listedByWeb = await http('GET', `/v1/tickets/${ticket.id}/attachments`)
  const items = (listedByWeb.body.items ?? listedByWeb.body.attachments ?? listedByWeb.body) as Array<{ id: string; fileId: string; filename: string }>
  const attachment = items.find((item) => item.fileId === fileId)!
  expect(attachment.filename).toBe(name)
  const download = await alphaRequest.fetch(`/v1/attachments/${attachment.id}/content`, { headers: HEADERS })
  expect(download.status()).toBe(200)
  expect(sha(await download.body()), 'the Web downloads what MCP sent').toBe(sha(bytes))
  expect(sha(await byLink(fileId)), 'and so does the link').toBe(sha(bytes))

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await expect(page.getByText(name).first()).toBeVisible()

  // Detaching on the Web ends the link too: the file is no longer readable through the ticket.
  const detached = await http('DELETE', `/v1/tickets/${ticket.id}/attachments/${attachment.id}`)
  expect(detached.status, JSON.stringify(detached.body)).toBeLessThan(300)
  const gone = await tool('file_download_link', { fileId })
  expect(gone.isError, 'a detached file is no longer served').toBe(true)
  expect(code(gone)).toBe('not_found')
})

test('an upload that does not finish cannot be attached on either side, and changes nothing', async () => {
  const api = await apiAs(alphaRequest, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-files-${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, 'unfinished upload')
  const channel = await api.createChannel(workspaceId, `e2e-files-${randomUUID().slice(0, 6)}`)

  // Started but not sent: UPLOADING. A body of the wrong length is refused by the transfer address.
  const start = await tool('file_upload_start', { workspaceId, filename: 'short.bin', byteSize: 1000 })
  const short = await fetch(start.data.uploadUrl, { method: 'PUT', headers: Object.fromEntries(Object.entries(start.data.headers as Record<string, string>).filter(([name]) => name.toLowerCase() !== 'content-length')), body: new Uint8Array(randomBytes(999)) })
  expect(short.status, 'a body that is not byteSize bytes is not accepted').toBeGreaterThanOrEqual(400)
  const state = (await tool('file_status', { fileId: start.data.id })).data.state
  expect(state).not.toBe('AVAILABLE')

  const mcpAttach = await tool('ticket_attachment_add', { ticketId: ticket.id, fileId: start.data.id })
  expect(mcpAttach.isError).toBe(true)
  const webAttach = await http('POST', `/v1/tickets/${ticket.id}/attachments`, { fileId: start.data.id })
  expect(webAttach.status).toBeGreaterThanOrEqual(400)
  const webMessage = await http('POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: 'with an unfinished file', fileIds: [start.data.id] })
  expect(webMessage.status).toBeGreaterThanOrEqual(400)
  const mcpMessage = await tool('message_send', { conversationId: channel.conversationId, body: { format: 'plain', value: 'with an unfinished file' }, fileIds: [start.data.id] })
  expect(mcpMessage.isError).toBe(true)
  // The same refusal in each interface's own vocabulary (core's validation is `invalid_arguments` over MCP).
  expect(webMessage.body.code).toBe('validation')
  expect(code(mcpMessage)).toBe('invalid_arguments')
  const afterTicket = await http('GET', `/v1/tickets/${ticket.id}/attachments`)
  expect((afterTicket.body.items ?? afterTicket.body.attachments ?? afterTicket.body) as unknown[]).toHaveLength(0)
  expect(await tool('message_list', { conversationId: channel.conversationId }).then((result) => result.data.messages)).toEqual([])

  // The exact length then finishes the same upload and the file becomes usable (the credential is for this one file).
  const exact = randomBytes(1000)
  const done = await fetch(start.data.uploadUrl, { method: 'PUT', headers: start.data.headers, body: new Uint8Array(exact) })
  expect(done.status).toBe(200)
  const attached = await tool('ticket_attachment_add', { ticketId: ticket.id, fileId: start.data.id })
  expect(attached.isError, JSON.stringify(attached.data).slice(0, 300)).toBe(false)
  expect(sha(await byLink(start.data.id))).toBe(sha(exact))
})
