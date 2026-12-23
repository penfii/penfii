import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// The Doc trash (PFI-193) in the real app: a deleted page is read-only with a banner, a manager restores it (to where it
// was, or to a place chosen in the picker when that place is gone) or erases it for good after a look at what goes. Every
// page here is made for the test (`e2e-trash-*`); the ones left in the trash are erased at the end.
const HEADERS = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : undefined) as T }
}

type Doc = { id: string; parentId: string | null; trash?: { canRestore: boolean }; rights: { edit: boolean } }

test.describe('Doc trash', () => {
  const made: string[] = []
  test.afterEach(async ({ page, request }) => {
    // The page leaves the open document first, so the clean-up below is not read by it as a deletion.
    await page.goto('about:blank')
    // Pages left in the trash by a failed test are erased; live ones are moved there first.
    await apiAs(request, accountA.email)
    for (const id of made.splice(0)) {
      await call(request, 'DELETE', `/v1/docs/${id}`)
      await call(request, 'POST', `/v1/docs/${id}/purge`)
    }
  })

  async function setup(request: APIRequestContext) {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const tag = `e2e-trash-${randomUUID().slice(0, 6)}`
    const create = async (title: string, parentId: string | null) => {
      const { status, body } = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `${tag} ${title}`, visibility: 'WORKSPACE', parentId, contentMd: `text of ${title}` })
      expect(status).toBe(201)
      made.push(body.id)
      return body.id
    }
    const read = async (id: string) => (await call<Doc>(request, 'GET', `/v1/docs/${id}`)).body
    return { workspaceId, tag, create, read }
  }

  test('a page in the trash is read-only, and a manager restores it to where it was', async ({ page, request }) => {
    const { workspaceId, tag, create, read } = await setup(request)
    const parent = await create('parent', null)
    const leaf = await create('leaf', parent)
    expect((await call(request, 'DELETE', `/v1/docs/${leaf}`)).status).toBe(204)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${leaf}`)
    const banner = page.getByRole('status').filter({ hasText: 'This document is in the trash. You can only read it.' })
    await expect(banner).toBeVisible()
    await expect(banner.getByText('No automatic deletion · until it is restored or deleted for good')).toBeVisible()
    await expect(banner.getByText(`Restores to: ${tag} parent`)).toBeVisible()
    await expect(page.getByText(`text of leaf`)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'More actions' })).toHaveCount(0)
    // It is not in the list.
    await expect(page.getByRole('navigation', { name: 'Document list' }).getByRole('link', { name: `${tag} leaf` })).toHaveCount(0)

    await banner.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(page.getByText('Document restored')).toBeVisible()
    await expect(banner).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
    expect((await read(leaf)).parentId).toBe(parent)
  })

  test('when the old place is gone the picker offers the places that may be used and restores to the one chosen', async ({ page, request, expectProblem, allowProblem }) => {
    // The first restore is refused on purpose (the old place is gone) and answers the picker.
    expectProblem(/^409 POST .*\/restore/)
    allowProblem(/^console\.error: Failed to load resource: .* 409 /)
    const { workspaceId, create, read } = await setup(request)
    const parent = await create('parent', null)
    const leaf = await create('leaf', parent)
    await call(request, 'DELETE', `/v1/docs/${leaf}`)
    await call(request, 'DELETE', `/v1/docs/${parent}`)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${leaf}`)
    await page.getByRole('button', { name: 'Restore', exact: true }).click()
    const picker = page.getByRole('dialog', { name: 'Choose where to restore it' })
    await expect(picker.getByText('The original place cannot be used. Only places you may use are shown.')).toBeVisible()
    const confirm = picker.getByRole('button', { name: 'Restore', exact: true })
    await expect(picker.getByRole('radio', { name: 'Space documents (top level)' })).toBeVisible()
    await expect(confirm).toBeDisabled()
    await picker.getByRole('radio', { name: 'Space documents (top level)' }).check()
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(page.getByText('Document restored')).toBeVisible()
    expect((await read(leaf)).parentId).toBeNull()
  })

  test('erasing for good shows what goes, then the page is gone for everybody', async ({ page, request, expectProblem, allowProblem }) => {
    // The open page reads again when it is erased and is then gone.
    expectProblem(/^404 GET .*\/v1\/docs\/[0-9a-f-]+$/)
    allowProblem(/^console\.error: Failed to load resource: .* 404 /)
    const { workspaceId, create } = await setup(request)
    const doomed = await create('doomed', null)
    // Its live connection is ended with it and may ask once more before the page has read that it is gone.
    allowProblem(new RegExp(`(/v1/ws/docs/${doomed}\\b.*404|404 GET \\S*/v1/ws/docs/${doomed}\\b)`))
    await call(request, 'DELETE', `/v1/docs/${doomed}`)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${doomed}`)
    await page.getByRole('button', { name: 'Delete for good…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Delete for good' })
    await expect(dialog.getByText('The text and the edit history')).toBeVisible()
    await expect(dialog.getByText('Originals shared with other documents, and the audit record')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await dialog.getByRole('button', { name: 'Delete for good', exact: true }).click()
    await expect(page.getByText('Document deleted for good')).toBeVisible()
    await expect.poll(async () => (await call(request, 'GET', `/v1/docs/${doomed}`)).status).toBe(404)
    const restore = await call<{ code: string }>(request, 'POST', `/v1/docs/${doomed}/restore`)
    expect(restore.status).toBe(404)
  })

  test('on a phone the banner stays in view and its buttons are touch-sized', async ({ page, request }) => {
    const { workspaceId, create } = await setup(request)
    const id = await create('phone', null)
    await call(request, 'DELETE', `/v1/docs/${id}`)
    await page.setViewportSize({ width: 390, height: 844 })
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${id}`)
    const restore = page.getByRole('button', { name: 'Restore', exact: true })
    await expect(restore).toBeVisible()
    const box = await restore.boundingBox()
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(43.99)
  })
})
