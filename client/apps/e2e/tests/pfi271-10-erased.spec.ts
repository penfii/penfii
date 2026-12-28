import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, type Api } from '../support/api'

const HEADERS = { 'x-penfii-client': '1' }

async function upload(api: Api, workspaceId: string, filename: string, content: Buffer): Promise<string> {
  const created = await api.request.post(`/v1/workspaces/${workspaceId}/files`, { headers: HEADERS, data: { filename, byteSize: content.length } })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = (await created.json()) as { id: string }
  const put = await api.request.put(`/v1/files/${id}/content`, { headers: { ...HEADERS, 'content-type': 'application/octet-stream' }, data: content })
  expect(put.status(), await put.text()).toBe(200)
  return id
}

// PFI-271 scenario 10 (PFI-232 + 266): what a deleted message and an erased Ticket leave behind. The backup, the dump,
// `files-verify` and the restore of the same scenario are an operator's steps and are not in the suite.
test('PFI-271-10 a deleted message and an erased Ticket leave only what something else uses', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const channel = await owner.createChannel(workspaceId, `e2e-delete-files-${Date.now()}`)
  const shared = Buffer.from(`used by a Doc too ${randomUUID()}\n`)
  const sharedId = await upload(owner, workspaceId, 'e2e-shared.txt', shared)
  const ownId = await upload(owner, workspaceId, 'e2e-own.txt', Buffer.from('only the message has this\n'))
  const sent = await owner.request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { ...HEADERS, 'idempotency-key': randomUUID() },
    data: { bodyMd: 'two files to delete', fileIds: [sharedId, ownId] },
  })
  expect(sent.status(), await sent.text()).toBe(201)
  const { attachments } = (await sent.json()) as { attachments: Array<{ id: string; fileId: string }> }
  const title = `e2e shared file ${Date.now()}`
  const doc = await owner.request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { ...HEADERS, 'idempotency-key': randomUUID() },
    data: { title, visibility: 'WORKSPACE', contentMd: `[e2e-shared.txt](penfii:file/${sharedId})` },
  })
  expect(doc.status(), await doc.text()).toBe(201)
  const { id: docId } = (await doc.json()) as { id: string }

  const project = await owner.createProject(workspaceId, `e2e-erased-${Date.now()}`)
  const ticket = await owner.createTicket(project.id, 'ERASEDMARK ticket')
  const ticketFile = await upload(owner, workspaceId, 'ERASEDMARK.txt', Buffer.from('ERASEDMARK\n'))
  const bound = await owner.request.post(`/v1/tickets/${ticket.id}/attachments`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { fileId: ticketFile } })
  expect(bound.ok(), await bound.text()).toBe(true)

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const message = page.locator('article[data-message-id]').filter({ hasText: 'two files to delete' })
  await message.hover()
  await message.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete' })
  await expect(dialog).toContainText('Delete this message and its files? This cannot be undone.')
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByText('two files to delete')).toHaveCount(0)

  for (const item of attachments) expect((await owner.request.get(`/v1/attachments/${item.id}/content`)).status()).toBe(404)
  expect((await owner.request.get(`/v1/files/${ownId}/content`)).status()).toBe(404)

  for (const command of ['trash', 'purge']) {
    const done = await owner.request.post(`/v1/tickets/${ticket.id}/commands/${command}`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: {} })
    expect(done.ok(), await done.text()).toBe(true)
  }
  expect((await owner.request.get(`/v1/tickets/${ticket.id}`)).status()).toBe(404)
  expect((await owner.request.get(`/v1/files/${ticketFile}/content`)).status()).toBe(404)

  await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
  const link = page.getByRole('link', { name: /e2e-shared\.txt/ })
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
  expect(await readFile(await download.path())).toEqual(shared)
})
