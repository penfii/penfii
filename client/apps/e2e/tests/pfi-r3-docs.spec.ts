import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { mcpCall, PNG_BASE64 } from '../support/mcp'
import { acquireMcpGrant, type McpGrant } from '../support/mcpGrant'

let token = ''
let grant: McpGrant | null = null
test.beforeAll(async ({ browser }) => {
  grant = await acquireMcpGrant(browser, accountB.email, { revokeGiven: true })
  test.skip(!grant, 'needs E2E_MCP_TOKEN (consented by e2e-b) or the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
  token = grant!.token
})

let sessionStarted = false

test.afterEach(async ({ page }) => {
  if (sessionStarted) {
    // Leave the page first: a read it still has on its way would meet the ended session and report a 401 after the watch has checked.
    await page.goto('about:blank')
    await page.context().request.post(`${process.env.E2E_BASE_URL}/v1/session/logout`, { headers: { 'x-penfii-client': '1' } })
    sessionStarted = false
  }
})

test.afterAll(async () => {
  await grant?.revoke()
})

async function tool(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const { isError, structured } = await mcpCall(token, 'qa-pfi-r3', name, args)
  if (isError) throw new Error(`MCP ${name}: ${JSON.stringify(structured)}`)
  return structured
}

test('PFI-008: a browser partial edit preserves other block identities and MCP updates respect read and draft modes', async ({ page, allowProblem }) => {
  test.setTimeout(120_000)
  await logIn(page, accountB.email)
  sessionStarted = true
  const request = page.context().request
  const workspaceId = (await (await request.get('/v1/workspaces')).json() as Array<{ id: string }>)[0]!.id
  const stamp = Date.now().toString(36)
  const file = await tool('file_create_small', { workspaceId, filename: `e2e-r3-${stamp}.png`, contentBase64: PNG_BASE64 })
  const created = await tool('doc_create', {
    workspaceId, title: `e2e-r3-${stamp}`, visibility: 'WORKSPACE', response: 'summary',
    content: { format: 'markdown', value: `First stable paragraph.\n\nChange just this paragraph.\n\n| Name | Value |\n|---|---|\n| left | right |\n\n![pixel](/v1/files/${file.id}/content)\n\nLast stable paragraph.` },
  })
  const docId = String(created.id)
  let outline = await tool('doc_get', { docId, representation: 'richtext' })
  const initial = (outline.content as { blocks: Array<{ id: string; type: string; content?: unknown; children?: unknown[] }> }).blocks
  expect(initial.map((block) => block.type)).toContain('table')
  expect(initial.map((block) => block.type)).toContain('image')
  const untouched = initial.filter((block) => !JSON.stringify(block).includes('Change just this paragraph.'))
  const beforeIds = untouched.map((block) => block.id)
  const beforeFileBlock = untouched.find((block) => block.type === 'image')

  await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
  await expect(page.locator('table tr')).toHaveCount(2)
  await expect(page.locator('img[src*="/content"]')).toHaveJSProperty('naturalWidth', 1)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const changedParagraph = page.getByText('Change just this paragraph.', { exact: true })
  await changedParagraph.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' with web edit')
  // The typed text is on the page before Save; the MCP read below must come after the server has the save.
  const saved = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === `/v1/docs/${docId}/content`)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await saved).ok(), 'the browser save was accepted').toBe(true)
  await expect(page.getByText('Change just this paragraph. with web edit')).toBeVisible()
  outline = await tool('doc_get', { docId, representation: 'richtext' })
  const afterBlocks = (outline.content as { blocks: Array<{ id: string; type: string; content?: unknown; children?: unknown[] }> }).blocks
  const afterIds = afterBlocks.filter((block) => !JSON.stringify(block).includes('Change just this paragraph.')).map((block) => block.id)
  expect(afterIds).toEqual(beforeIds)
  expect(new Set(afterBlocks.map((block) => block.id)).size).toBe(afterBlocks.length)
  expect(afterBlocks.find((block) => block.id === beforeFileBlock?.id)).toEqual(beforeFileBlock)

  // Read mode follows both block edits without a reload and does not fetch the full page repeatedly.
  await page.reload()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  let reads = 0
  page.on('request', (requestEvent) => {
    if (requestEvent.method() === 'GET' && new URL(requestEvent.url()).pathname === `/v1/docs/${docId}`) reads += 1
  })
  const blocks = (await tool('doc_get', { docId, representation: 'block' })).outline as Array<{ id: string; type: string }>
  const firstParagraph = blocks.find((block) => block.type === 'paragraph')!
  let current = Number(outline.revisionNo)
  const blockEdit = await tool('doc_blocks_edit', { docId, expectedRevision: current, operations: [{ op: 'replace', blockId: firstParagraph.id, content: { format: 'plain', value: 'Updated live by MCP blocks.' } }] })
  expect(blockEdit.changed).toBe(true)
  current = Number(blockEdit.revisionNo)
  await expect(page.getByText('Updated live by MCP blocks.')).toBeVisible()
  const rich = (await tool('doc_get', { docId, representation: 'richtext' })).content
  const richValue = rich as { blocks: Array<{ id: string; type: string; props: Record<string, unknown>; content: unknown; children: unknown[] }> }
  const second = richValue.blocks.find((block) => block.type === 'paragraph' && JSON.stringify(block.content).includes('Last stable paragraph'))!
  const saveContent = structuredClone(richValue)
  const last = saveContent.blocks.find((block) => block.id === second.id)!
  last.content = [{ type: 'text', text: 'Updated live by MCP richtext save.', styles: {} }]
  const summary = await tool('doc_save', { docId, expectedRevision: current, content: { format: 'richtext', value: saveContent }, response: 'summary' })
  expect(summary.response).toBe('summary')
  await expect(page.getByText('Updated live by MCP richtext save.')).toBeVisible()
  await expect(page.locator('table')).toHaveCount(1)
  await expect(page.locator('img[src*="/content"]')).toHaveCount(1)
  expect(reads).toBeLessThanOrEqual(4)

  // A local edit remains intact after another revision lands; save reports the version conflict.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const draft = page.locator('.bn-editor[contenteditable=true]').first()
  await draft.click()
  await page.keyboard.type('draft kept after MCP edit')
  const afterSave = await tool('doc_get', { docId, representation: 'richtext' })
  const content = structuredClone(afterSave.content as { blocks: Array<{ id: string; type: string; props: Record<string, unknown>; content: unknown; children: unknown[] }> })
  const paragraph = content.blocks.find((block) => block.type === 'paragraph')!
  paragraph.content = [{ type: 'text', text: 'MCP wins stored revision.', styles: {} }]
  const landed = await tool('doc_save', { docId, expectedRevision: Number(afterSave.revisionNo), content: { format: 'richtext', value: content }, response: 'summary' })
  expect(landed.changed).toBe(true)
  await expect(draft).toContainText('draft kept after MCP edit')
  allowProblem(/409 PUT .*\/v1\/docs\/[^ ]+\/content/)
  allowProblem(/console\.error: Failed to load resource: the server responded with a status of 409/)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(/Someone saved this page first/)).toBeVisible()
  await expect(draft).toContainText('draft kept after MCP edit')

  // PFI-015: MCP layout and comment attachment are reflected by the same user's document screen.
  await page.reload()
  await tool('doc_update', { docId, fullWidth: true })
  await expect(page.locator('.doc-page')).toHaveClass(/is-wide/)
  const commentFile = await tool('file_create_small', { workspaceId, filename: `e2e-r3-comment-${stamp}.txt`, contentBase64: Buffer.from(`comment-file-${stamp}`).toString('base64') })
  await tool('doc_comment_create', { docId, body: { format: 'plain', value: `comment with attached file ${stamp}` }, fileIds: [commentFile.id] })
  const comments = await tool('doc_comment_list', { docId })
  expect(JSON.stringify(comments)).toContain(`comment with attached file ${stamp}`)
  await page.reload()
  await expect(page.locator('.doc-comments')).toContainText(`comment with attached file ${stamp}`)
  await expect(page.locator('.doc-comments')).toContainText(`e2e-r3-comment-${stamp}.txt`)

  // The team link from project_create is shown by Project settings.
  const me = await (await request.get('/v1/me')).json() as { id: string }
  const team = await tool('team_create', { workspaceId, name: `e2e-r3-team-${stamp}`, members: [{ userId: me.id, role: 'MANAGER' }] })
  const project = await tool('project_create', { workspaceId, name: `e2e-r3-project-${stamp}`, teamIds: [team.id] })
  await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
  await expect(page.getByRole('heading', { name: 'Permissions' })).toBeVisible()
  await expect(page.getByRole('button', { name: `Unlink e2e-r3-team-${stamp}` })).toBeVisible()

  // MCP source-message links appear in the Ticket panel.
  const channel = await tool('channel_create', { workspaceId, name: `e2e-r3-origin-${stamp}`, visibility: 'PUBLIC' })
  const message = await tool('message_send', { conversationId: channel.id, body: { format: 'plain', value: `origin message ${stamp}` } })
  const originTicket = await tool('ticket_create', { projectId: project.id, title: `e2e-r3-origin-ticket-${stamp}`, originMessageId: message.id })
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${originTicket.id}`)
  const origin = page.getByRole('region', { name: 'Created from' })
  await expect(origin).toContainText('Open the original message')
  await expect(origin.getByRole('link')).toHaveAttribute('href', new RegExp(`message=${message.id}`))

  // MCP archive/trash filters agree with the Web UI's text, kind, sort and archived-only controls.
  const archiveTitle = `e2e-r3-archive-${stamp}`
  const archiveOne = await tool('ticket_create', { projectId: project.id, title: `${archiveTitle}-one` })
  const archiveTwo = await tool('ticket_create', { projectId: project.id, title: `${archiveTitle}-two` })
  await tool('ticket_archive', { ticketId: archiveOne.id })
  await tool('ticket_archive', { ticketId: archiveTwo.id })
  const archived = await tool('archive_list', { projectId: project.id, text: archiveTitle, kind: 'TASK', sort: 'oldest', limit: 20 })
  expect((archived.items as Array<{ title: string }>).map((item) => item.title)).toEqual([`${archiveTitle}-one`, `${archiveTitle}-two`])
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await page.getByRole('button', { name: 'Archived tickets' }).click()
  const archivePanel = page.locator('.archive-panel')
  await archivePanel.getByRole('searchbox', { name: 'Search archived tickets' }).fill(archiveTitle)
  await archivePanel.getByLabel('Kind').selectOption('TASK')
  await archivePanel.getByLabel('Sort').selectOption('oldest')
  const archiveRows = archivePanel.locator('.lifecycle-scroll li')
  await expect(archiveRows).toHaveCount(2)
  await expect(archiveRows.nth(0)).toContainText(`${archiveTitle}-one`)
  await expect(archiveRows.nth(1)).toContainText(`${archiveTitle}-two`)

  const trashTitle = `e2e-r3-trash-${stamp}`
  const trashArchived = await tool('ticket_create', { projectId: project.id, title: `${trashTitle}-archived` })
  const trashLive = await tool('ticket_create', { projectId: project.id, title: `${trashTitle}-live` })
  await tool('ticket_archive', { ticketId: trashArchived.id })
  await tool('ticket_trash', { ticketId: trashArchived.id })
  await tool('ticket_trash', { ticketId: trashLive.id })
  const archivedTrash = await tool('trash_list', { projectId: project.id, text: trashTitle, archived: true, sort: 'key', limit: 20 })
  const unarchivedTrash = await tool('trash_list', { projectId: project.id, text: trashTitle, archived: false, sort: 'key', limit: 20 })
  expect((archivedTrash.items as Array<{ title: string }>).map((item) => item.title)).toEqual([`${trashTitle}-archived`])
  expect((unarchivedTrash.items as Array<{ title: string }>).map((item) => item.title)).toEqual([`${trashTitle}-live`])
  await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
  const trash = page.getByRole('region', { name: 'Trash' })
  await trash.getByRole('searchbox', { name: 'Search the trash' }).fill(trashTitle)
  await trash.getByLabel('Sort').selectOption('key')
  await trash.getByLabel('Archived only').check()
  const trashRows = trash.locator('.trash-row')
  await expect(trashRows).toHaveCount(1)
  await expect(trashRows.first()).toContainText(`${trashTitle}-archived`)
  await trash.getByLabel('Archived only').uncheck()
  await expect(trashRows).toHaveCount(2)
  await expect(trashRows.nth(0)).toContainText(`${trashTitle}-archived`)
  await expect(trashRows.nth(1)).toContainText(`${trashTitle}-live`)
})

test('PFI-015: MCP sequence cursors match the Web UI newer timeline and older thread pages', async ({ page }) => {
  test.setTimeout(180_000)
  let api
  try {
    api = await apiAs(page.context().request, accountB.email)
    sessionStarted = true
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0
    if (status === 401 || status === 429) throw new Error(`e2e-b REST login returned HTTP ${status}; stop without retry`)
    throw error
  }
  const workspaceId = await api.workspaceId()
  const stamp = randomUUID().slice(0, 8)
  const channel = await api.createChannel(workspaceId, `e2e-r3-pages-${stamp}`)
  const send = async (conversationId: string, text: string, threadRootId: string | null = null): Promise<{ id: string; streamSeq: number }> => {
    const response = await api!.request.post(`/v1/conversations/${conversationId}/messages`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: {
        bodySchemaVersion: 1,
        body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
        threadRootId,
        replyToId: null,
      },
    })
    if (response.status() === 401 || response.status() === 429) throw new Error(`e2e-b REST message creation returned HTTP ${response.status()}; stop without retry`)
    expect(response.ok(), 'REST message creation status').toBe(true)
    return await response.json() as { id: string; streamSeq: number }
  }
  const rootMessages: Array<{ id: string; streamSeq: number; text: string }> = []
  for (let index = 0; index < 101; index += 1) {
    const text = `e2e-r3-newer-${stamp}-${index}`
    rootMessages.push({ ...(await send(channel.conversationId, text)), text })
  }

  // Ask MCP for one known forward page, then compare the UI's next page to the same MCP cursor.
  const anchor = rootMessages[0]!
  const firstNewer = await tool('message_list', { conversationId: channel.conversationId, afterSeq: anchor.streamSeq, limit: 50 })
  const firstNewerMessages = firstNewer.messages as Array<{ id: string; streamSeq: number }>
  expect(firstNewerMessages).toHaveLength(50)
  const newerCursor = Math.max(...firstNewerMessages.map((message) => message.streamSeq))
  const expectedNewer = await tool('message_list', { conversationId: channel.conversationId, afterSeq: newerCursor, limit: 50 })
  const expectedNewerMessages = expectedNewer.messages as Array<{ id: string; streamSeq: number }>
  expect(expectedNewerMessages).toHaveLength(50)

  const timelineResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname === `/v1/conversations/${channel.conversationId}/messages`
      && url.searchParams.get('afterSeq') === String(newerCursor)
      && response.status() === 200
  })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}?message=${anchor.id}`)
  await expect(page.locator(`[data-message-id="${anchor.id}"]`)).toBeVisible()
  await page.locator('.transcript .scroller').evaluate((element) => { element.scrollTop = element.scrollHeight })
  const browserNewerMessages = await (await timelineResponse).json() as Array<{ id: string; streamSeq: number }>
  const ids = (messages: Array<{ id: string }>) => messages.map((message) => message.id).sort()
  expect(ids(browserNewerMessages)).toEqual(ids(expectedNewerMessages))
  await expect.poll(async () => {
    const rendered = await page.locator('.transcript .scroller [data-message-id]').evaluateAll((elements) => elements.map((element) => element.getAttribute('data-message-id')))
    return expectedNewerMessages.every((message) => rendered.includes(message.id))
  }).toBe(true)
  for (const message of expectedNewerMessages) {
    const source = rootMessages.find((candidate) => candidate.id === message.id)!
    await expect(page.locator(`[data-message-id="${message.id}"]`)).toContainText(source.text)
  }

  const threadRoot = await send(channel.conversationId, `e2e-r3-thread-root-${stamp}`)
  const replies: Array<{ id: string; streamSeq: number; text: string }> = []
  for (let index = 0; index < 101; index += 1) {
    const text = `e2e-r3-older-reply-${stamp}-${index}`
    replies.push({ ...(await send(channel.conversationId, text, threadRoot.id)), text })
  }
  const targetReply = replies.at(-1)!
  const openThread = await tool('thread_messages_list', { messageId: threadRoot.id, beforeSeq: targetReply.streamSeq + 1, limit: 50 })
  const openThreadMessages = openThread.messages as Array<{ id: string; streamSeq: number }>
  expect(openThreadMessages).toHaveLength(50)
  const olderCursor = Math.min(...openThreadMessages.map((message) => message.streamSeq))
  const expectedOlder = await tool('thread_messages_list', { messageId: threadRoot.id, beforeSeq: olderCursor, limit: 50 })
  const expectedOlderMessages = expectedOlder.messages as Array<{ id: string; streamSeq: number }>
  expect(expectedOlderMessages).toHaveLength(50)

  const threadResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname === `/v1/messages/${threadRoot.id}/thread`
      && url.searchParams.get('beforeSeq') === String(olderCursor)
      && response.status() === 200
  })
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}/t/${threadRoot.id}?message=${targetReply.id}`)
  await expect(page.locator(`[data-message-id="${targetReply.id}"]`)).toBeVisible()
  await page.locator('.thread-column .scroller').evaluate((element) => { element.scrollTop = 0 })
  const browserOlderMessages = await (await threadResponse).json() as Array<{ id: string; streamSeq: number }>
  expect(ids(browserOlderMessages)).toEqual(ids(expectedOlderMessages))
  await expect.poll(async () => {
    const rendered = await page.locator('.thread-column .scroller [data-message-id]').evaluateAll((elements) => elements.map((element) => element.getAttribute('data-message-id')))
    return expectedOlderMessages.every((message) => rendered.includes(message.id))
  }).toBe(true)
  for (const message of expectedOlderMessages) {
    const source = replies.find((candidate) => candidate.id === message.id)!
    await expect(page.locator(`.thread-column [data-message-id="${message.id}"]`)).toContainText(source.text)
  }
})
