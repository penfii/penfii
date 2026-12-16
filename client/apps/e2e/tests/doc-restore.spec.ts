import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { Api, apiAs, signedInContext } from '../support/api'
import { expect, test } from '../support/test'

// Restoring a Doc Version (one server operation for the web app, the API and MCP). An editor who cannot read one of the
// links of the Version restores it in the browser: the server keeps that link as stored, shows them nothing about it,
// keeps the page as it was as a Version, and the owner still sees the whole text. Every page here is made for the test
// (`e2e-restore-*`) and deleted at the end.
const HEADERS = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

type Doc = { id: string; title: string; revisionNo: number; contentMd: string }

test('an editor restores a Version that names a page they cannot read: the link is kept, shown to no one, and the page as it was becomes a Version', async ({ request, browser, watchPage }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = `e2e-restore-${randomUUID().slice(0, 8)}`
  const created: string[] = []
  const make = async (fields: Record<string, unknown>) => {
    const doc = await call<Doc>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, fields)
    created.push(doc.id)
    return doc
  }
  const { context, page: editor } = await signedInContext(browser, accountB.email, watchPage)
  try {
    const editorId = (await new Api(editor.request).me()).id
    const hiddenTitle = `${tag} Zyxquartz hidden`
    const hidden = await make({ title: hiddenTitle, visibility: 'RESTRICTED', contentMd: 'classified' })
    const open = await make({ title: `${tag} open`, visibility: 'WORKSPACE', contentMd: 'public' })
    const raw = `Intro [open](penfii:doc/${open.id}) and [hid](penfii:doc/${hidden.id}) end.`
    const target = await make({ title: `${tag} page`, visibility: 'WORKSPACE', contentMd: raw, participants: [{ userId: editorId, role: 'EDITOR' }] })
    const stored = (await owner.doc(target.id)).contentMd
    expect(stored).toContain(hidden.id)
    await call(request, 'POST', `/v1/docs/${target.id}/versions`, { expectedRevisionNo: target.revisionNo })
    const plain = await call<Doc>(request, 'PUT', `/v1/docs/${target.id}/content`, { expectedRevisionNo: target.revisionNo, title: `${tag} page`, contentMd: 'Plain text now.' })

    // The editor opens History in the browser and restores Version 1 after the confirmation.
    await editor.goto(`/w/${workspaceId}/docs?doc=${target.id}`)
    await expect(editor.locator('.doc-content')).toContainText('Plain text now.')
    await editor.getByRole('button', { name: 'History' }).click()
    await editor.getByRole('button', { name: 'Restore' }).click()
    const dialog = editor.getByRole('dialog')
    await expect(dialog).toContainText('Restore Version 1 now?')
    const restored = editor.waitForResponse((answer) => answer.request().method() === 'POST' && new URL(answer.url()).pathname === `/v1/docs/${target.id}/versions/1/restore`)
    await dialog.getByRole('button', { name: 'Restore', exact: true }).click()
    const answer = await restored
    expect(answer.status()).toBe(200)
    const body = await answer.text()
    const json = JSON.parse(body) as Doc & { keptVersionNo: number | null; restoredVersionNo: number }
    expect(json).toMatchObject({ revisionNo: plain.revisionNo + 1, keptVersionNo: 2, restoredVersionNo: 1 })
    // What the browser got carries nothing about the page it cannot read: no id, no title, no figure.
    for (const secret of [hidden.id, hiddenTitle, 'Zyxquartz', 'dropped']) expect(body).not.toContain(secret)
    expect(json.contentMd).toContain(`penfii:doc/${open.id}`)
    expect(json.contentMd.match(/penfii:restricted\//g)).toHaveLength(1)

    // The page shows the restored text and no editor opened.
    await expect(editor.locator('.doc-content')).toContainText('Intro')
    await expect(editor.locator('.doc-content')).not.toContainText('Plain text now.')
    await expect(editor.getByRole('textbox', { name: 'Document body' })).toHaveCount(0)
    expect(await editor.content()).not.toContain('Zyxquartz')

    // Stored: the Version's own text, the hidden link included, for the one who can read everything.
    expect((await owner.doc(target.id)).contentMd).toBe(stored)
    const versions = await call<{ items: Array<{ versionNo: number; title: string }> }>(request, 'GET', `/v1/docs/${target.id}/versions`)
    expect(versions.items.map((item) => item.versionNo).sort()).toEqual([1, 2])
    // The reference index follows the stored text: the owner finds the page among the references of the hidden page, the
    // editor and anyone else who cannot read it find nothing, not even that it exists.
    const owned = await call<{ items: Array<{ sourceId: string }> }>(request, 'GET', `/v1/docs/${hidden.id}/references`)
    expect(owned.items.map((item) => item.sourceId)).toContain(target.id)
    expect((await editor.request.get(`/v1/docs/${hidden.id}/references`)).status()).toBe(404)
    expect((await editor.request.get(`/v1/docs/${hidden.id}`)).status()).toBe(404)
    // A second restore at the revision the first one answered with is a conflict only if the page moved: this one is
    // equal to Version 1, so it changes nothing.
    const again = await editor.request.post(`/v1/docs/${target.id}/versions/1/restore`, { headers: HEADERS, data: { expectedRevisionNo: json.revisionNo } })
    expect(again.status()).toBe(200)
    expect(((await again.json()) as Doc).revisionNo).toBe(json.revisionNo)
    const stale = await editor.request.post(`/v1/docs/${target.id}/versions/1/restore`, { headers: HEADERS, data: { expectedRevisionNo: plain.revisionNo } })
    expect(stale.status()).toBe(409)
  } finally {
    await context.close()
    for (const id of created.reverse()) await request.fetch(`/v1/docs/${id}`, { method: 'DELETE', headers: HEADERS })
    await request.post('/v1/session/logout', { headers: HEADERS })
  }
})
