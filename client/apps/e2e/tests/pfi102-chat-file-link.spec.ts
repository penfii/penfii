import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request as playwrightRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn, type Api } from '../support/api'

const HEADERS = { 'x-penfii-client': '1' }
// A 1×1 PNG.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

/** A file that `api`'s person uploads (stored, AVAILABLE) and has not attached to anything yet. */
async function upload(api: Api, workspaceId: string, filename: string, content: Buffer): Promise<string> {
  const created = await api.request.post(`/v1/workspaces/${workspaceId}/files`, { headers: HEADERS, data: { filename, byteSize: content.length } })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = (await created.json()) as { id: string }
  const put = await api.request.put(`/v1/files/${id}/content`, { headers: { ...HEADERS, 'content-type': 'application/octet-stream' }, data: content })
  expect(put.status(), await put.text()).toBe(200)
  expect(((await put.json()) as { state: string }).state).toBe('AVAILABLE')
  return id
}

// PFI-102 / DECISIONS M18 #4: a file link written in a message opens for another member through the message's attachment
// (`/v1/attachments/<id>/content`), never through the uploader's own file address.
test.describe('PFI-102 chat file links', () => {
  test('another member opens a file link and sees an inline image in a message', async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const channel = await owner.createChannel(workspaceId, `e2e-chat-file-${Date.now()}`)
    const memberRequest = await playwrightRequest.newContext({ baseURL: test.info().project.use.baseURL, ignoreHTTPSErrors: test.info().project.use.ignoreHTTPSErrors })
    const memberId = (await (await apiAs(memberRequest, accountB.email)).me()).id
    await memberRequest.dispose()
    await owner.addChannelMember(channel.id, memberId)

    const notes = Buffer.from(`e2e chat file ${randomUUID()}\n`)
    const fileId = await upload(owner, workspaceId, 'e2e-notes.txt', notes)
    const imageId = await upload(owner, workspaceId, 'e2e-pixel.png', PIXEL)
    const sent = await owner.request.post(`/v1/conversations/${channel.conversationId}/messages`, {
      headers: { ...HEADERS, 'idempotency-key': randomUUID() },
      data: { bodyMd: `notes: [e2e-notes.txt](penfii:file/${fileId})\n\n![e2e-pixel](penfii:file/${imageId})`, fileIds: [fileId, imageId] },
    })
    expect(sent.status(), await sent.text()).toBe(201)
    const message = (await sent.json()) as { attachments: Array<{ id: string; fileId: string }> }
    const attachmentOf = (id: string) => message.attachments.find((item) => item.fileId === id)!.id

    await logIn(page, accountB.email)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const body = page.locator('.md-body').filter({ hasText: 'notes:' })
    const link = body.getByRole('link', { name: /e2e-notes\.txt/ })
    await expect(link).toHaveAttribute('href', `/v1/attachments/${attachmentOf(fileId)}/content`)
    const image = body.locator('img')
    await expect(image).toHaveAttribute('src', `/v1/attachments/${attachmentOf(imageId)}/content`)
    await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(1)
    expect(await page.content()).not.toContain(`/v1/files/${fileId}`)

    // The unread mark goes when the message is read, and the list moves up by its height (PFI-242): a press before that and a
    // release after it are not a click on the link.
    await expect(page.locator('.unread-flag')).toHaveCount(0)
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
    expect(await readFile(await download.path())).toEqual(notes)
  })
})
