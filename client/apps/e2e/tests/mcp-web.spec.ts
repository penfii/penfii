import { createHash, randomBytes } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { mcpCall, PNG_BASE64 } from '../support/mcp'
import { acquireMcpGrant, type McpGrant } from '../support/mcpGrant'

// What an MCP client writes, seen in the real browser (PFI-019). It needs a token of the test account made through the
// consent screen: `run.sh` makes it itself on its disposable stack (`support/mcpGrant.ts`), or give one in `E2E_MCP_TOKEN`
// (scopes for docs, tickets, projects, files and members) with the stack's MCP gateway on; without either the spec is
// skipped. The MCP side is spoken over HTTP by this file (a protocol-level client): what a product client such as
// Claude Code or Codex does with the same tools is recorded in the ticket of the check, not here.
//
// Left behind on the stack (report it when the run is done): the `e2e-mcp-*` Doc, Project and invitee account, the uploaded
// `e2e-*` files and the accepted invitation; the token's scopes do not allow the destructive tools. The Ticket is moved to
// its Project's trash. A token this spec made is revoked at the end; one given in `E2E_MCP_TOKEN` is not (revoke it yourself).

let token = ''
let grant: McpGrant | null = null
test.beforeAll(async ({ browser }) => {
  grant = await acquireMcpGrant(browser, accountA.email)
  test.skip(!grant, 'needs E2E_MCP_TOKEN (a consented token of the test account) or the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
  token = grant!.token
})
test.afterAll(async () => {
  await grant?.revoke()
})

const PNG = Buffer.from(PNG_BASE64, 'base64')

async function tool(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const { isError, structured } = await mcpCall(token, 'e2e', name, args)
  return isError ? { error: structured.error } : structured
}

test('a Doc written through MCP shows its table and picture, a text edit reaches the open page, and a retry makes no second page', async ({ page, request }) => {
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  const stamp = Date.now().toString(36)
  const file = await tool('file_create_small', { workspaceId, filename: `e2e-${stamp}.png`, contentBase64: PNG.toString('base64') })
  expect(file.state).toBe('AVAILABLE')
  const markdown = `# MCP page ${stamp}\n\n| Name | Value |\n|---|---|\n| a | 1 |\n| b | 2 |\n\n![pixel](penfii:file/${file.id})\n\nTail paragraph.`
  const args = { workspaceId, title: `e2e-mcp-${stamp}`, visibility: 'WORKSPACE', content: { format: 'markdown', value: markdown }, response: 'summary', idempotencyKey: `e2e-${stamp}` }
  const made = await tool('doc_create', args)
  const again = await tool('doc_create', args)
  expect(again.id, 'a retry with the same key returns the same page').toBe(made.id)

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${made.id}`)
  await expect(page.locator('table')).toHaveCount(1)
  await expect(page.locator('table tr')).toHaveCount(3)
  await expect(page.locator('img[src*="/content"]')).toHaveJSProperty('naturalWidth', 1)
  const tree = await (await request.get(`/v1/workspaces/${workspaceId}/docs/tree`, { headers: { 'x-penfii-client': '1' } })).text()
  expect(tree.split(`e2e-mcp-${stamp}`).length - 1, 'one page of that title after the retry').toBe(1)

  // The text edit changes one paragraph and preserves the table and picture.
  const source = await tool('doc_get', { docId: made.id })
  expect(source.content).toBe(markdown)
  const edits = [{ op: 'replace', find: 'Tail paragraph.', with: 'Tail **edited by MCP**' }]
  const edited = await tool('doc_text_edit', { docId: made.id, expectedRevision: source.revisionNo, edits })
  expect(edited.revisionNo).toBe(source.revisionNo + 1)
  await page.reload()
  await expect(page.getByText('edited by MCP')).toBeVisible()
  await expect(page.locator('table')).toHaveCount(1)
  await expect(page.locator('img[src*="/content"]')).toHaveCount(1)
  // The same stale revision again is a conflict and changes nothing.
  const stale = await tool('doc_text_edit', { docId: made.id, expectedRevision: source.revisionNo, edits })
  expect(stale.error?.code).toBe('version_conflict')
})

test('a file moved outside the conversation arrives intact and shows on a Ticket comment; the ticket comment takes the file once', async ({ page, request }) => {
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  const stamp = Date.now().toString(36)
  const project = await tool('project_create', { workspaceId, name: `e2e-mcp-${stamp}` })
  const ticket = await tool('ticket_create', { projectId: project.id, title: `e2e-ticket-${stamp}` })
  const bytes = randomBytes(1_500_000)
  const start = await tool('file_upload_start', { workspaceId, filename: `e2e-${stamp}.bin`, byteSize: bytes.length })
  const put = await fetch(start.uploadUrl, { method: 'PUT', headers: start.headers, body: bytes })
  expect(put.status).toBe(200)
  expect((await tool('file_status', { fileId: start.id })).state).toBe('AVAILABLE')
  const link = await tool('file_download_link', { fileId: start.id })
  const back = Buffer.from(await (await fetch(link.downloadUrl)).arrayBuffer())
  expect(createHash('sha256').update(back).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'))

  const comment = await tool('ticket_comment', { ticketId: ticket.id, body: { format: 'plain', value: `see the file ${stamp}` }, fileIds: [start.id] })
  expect(comment.error).toBeUndefined()
  const second = await tool('ticket_comment', { ticketId: ticket.id, body: { format: 'plain', value: 'again' }, fileIds: [start.id] })
  expect(second.error?.code, 'a file already attached is refused').toBe('file_attached')

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await expect(page.getByText(`see the file ${stamp}`)).toBeVisible()
  await expect(page.getByText(`e2e-${stamp}.bin`).first()).toBeVisible()
  // The open Ticket reads its attachments again when its live connection is ready: the screen goes first, so that no read
  // of it meets the trashed Ticket.
  await page.close()
  await tool('ticket_trash', { ticketId: ticket.id })
})

test('an invitation made through MCP gives the link of the service address, a new link stops the old one, and the link joins a person', async ({ request, browser, watchPage, allowProblem }) => {
  const url = new URL(process.env.E2E_BASE_URL ?? 'http://127.0.0.1')
  test.skip(url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'invitation links need an https service address that is not loopback')
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  const stamp = Date.now().toString(36)
  const email = `e2e-mcp-invitee-${stamp}@example.test`
  const first = await tool('invitation_create', { workspaceId, email, idempotencyKey: `inv-${stamp}` })
  expect(first.inviteLink).toBe(`${process.env.E2E_BASE_URL}/invite/${String(first.inviteLink).split('/invite/')[1]}`)
  const retry = await tool('invitation_create', { workspaceId, email, idempotencyKey: `inv-${stamp}` })
  expect(retry.id, 'the retry is the same invitation').toBe(first.id)
  expect(retry.inviteLink, 'and the link is not kept to be given again').toBeFalsy()
  expect((await tool('invitation_create', { workspaceId, email })).error?.code).toBe('invitation_open')
  const second = await tool('invitation_reissue', { workspaceId, invitationId: first.id })
  expect(second.inviteLink).not.toBe(first.inviteLink)

  allowProblem(/40[1-4] (GET|POST) /)
  allowProblem(/Failed to load resource/)
  const guest = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const page = await guest.newPage()
  watchPage(page)
  try {
    await page.goto(new URL(first.inviteLink).pathname)
    await expect(page.getByRole('heading', { name: 'This invitation link cannot be used' })).toBeVisible()
    await page.goto(new URL(second.inviteLink).pathname)
    await expect(page.getByText('Invitation to')).toContainText(email)
    await page.getByLabel('Display name').fill(`e2e-mcp-invitee-${stamp}`)
    await page.getByLabel('Password').fill(`Invitee-pass-${stamp}-long`)
    await page.getByRole('button', { name: 'Join', exact: true }).click()
    await expect(page.getByText('You joined.')).toBeVisible()
  } finally {
    await guest.request.post('/v1/session/logout', { headers: { 'x-penfii-client': '1' } })
    await guest.close()
  }
})
