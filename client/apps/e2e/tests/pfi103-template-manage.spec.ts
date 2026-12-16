import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { expect, test } from '../support/test'

// PFI-103 (docs/markdown/consumers.md, Templates): a template's Markdown is edited and deleted in the web app. The
// edit saves the exact Markdown typed, a document made from the template before keeps its own text, and a delete
// asks first and leaves that document as it is.

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

type Doc = { id: string; contentMd: string }
type Template = { id: string; name: string; contentMd: string; version: number }

test('a template is edited as Markdown and deleted after a confirmation; documents made from it keep their text', async ({ page }) => {
  const request = page.request
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const root = `/v1/workspaces/${workspace}`
  const tag = `e2e-template-${randomUUID().slice(0, 8)}`
  const cleanup = new Map<string, string>()
  try {
    const before = '## Agenda\n\n- [ ] first item'
    const source = await call<Doc>(request, 'POST', `${root}/docs`, { title: `${tag} source`, visibility: 'WORKSPACE', contentMd: before })
    cleanup.set(`/v1/docs/${source.id}`, 'DELETE')
    const name = `${tag} weekly`
    const template = await call<Template>(request, 'POST', `${root}/doc-templates`, { name, fromDocId: source.id })
    cleanup.set(`${root}/doc-templates/${template.id}`, 'DELETE')
    const made = await call<Doc>(request, 'POST', `${root}/docs`, { title: `${tag} made earlier`, visibility: 'WORKSPACE', templateId: template.id })
    cleanup.set(`/v1/docs/${made.id}`, 'DELETE')
    const madeText = (await call<Doc>(request, 'GET', `/v1/docs/${made.id}`)).contentMd
    expect(madeText).toBe(before)

    await page.goto(`/w/${workspace}/docs`)
    await page.getByRole('button', { name: 'Manage templates' }).click()
    const manager = page.getByRole('dialog', { name: 'Templates' })
    await manager.getByRole('button', { name: `Edit “${name}”` }).click()
    const editor = page.getByRole('dialog', { name: `Edit template: ${name}` })
    const nameField = editor.getByRole('textbox', { name: 'Template name' })
    await expect(nameField).toHaveValue(name)
    const content = editor.getByRole('textbox', { name: 'Template content' })
    await expect(content).toHaveValue(before)
    const renamed = `${tag} weekly sync`
    const after = '## Agenda\n\n| Topic | Owner |\n| --- | --- |\n| Budget | `ops` |\n\n- [x] first item\n- [ ] **second** item'
    await nameField.fill(renamed)
    await content.fill(after)
    const saving = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === `${root}/doc-templates/${template.id}`)
    await editor.getByRole('button', { name: 'Save changes' }).click()
    expect((await saving).ok()).toBe(true)
    const list = page.getByRole('dialog', { name: 'Templates' })
    await expect(list.getByRole('status')).toHaveText('Template saved.')
    await expect(list.getByText(renamed, { exact: true })).toBeVisible()
    const saved = await call<Template>(request, 'GET', `${root}/doc-templates/${template.id}`)
    expect(saved.name).toBe(renamed)
    expect(saved.contentMd).toBe(after)
    expect((await call<Doc>(request, 'GET', `/v1/docs/${made.id}`)).contentMd).toBe(madeText)

    // Delete asks first; cancelling keeps the template.
    await list.getByRole('button', { name: `Delete “${renamed}”` }).click()
    const confirm = page.getByRole('dialog', { name: 'Delete template' })
    await expect(confirm).toContainText(`Delete the template “${renamed}”? Documents already made from it stay as they are.`)
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirm).toHaveCount(0)
    expect((await call<Template>(request, 'GET', `${root}/doc-templates/${template.id}`)).name).toBe(renamed)
    await list.getByRole('button', { name: `Delete “${renamed}”` }).click()
    const deleting = page.waitForResponse((response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname === `${root}/doc-templates/${template.id}`)
    await page.getByRole('dialog', { name: 'Delete template' }).getByRole('button', { name: 'Delete', exact: true }).click()
    expect((await deleting).ok()).toBe(true)
    cleanup.delete(`${root}/doc-templates/${template.id}`)
    await expect(list.getByRole('status')).toHaveText(`Deleted the template “${renamed}”.`)
    await expect(list.getByText(renamed, { exact: true })).toHaveCount(0)
    const gone = await request.fetch(`${root}/doc-templates/${template.id}`, { headers })
    expect(gone.status()).toBe(404)
    expect((await call<Doc>(request, 'GET', `/v1/docs/${made.id}`)).contentMd).toBe(madeText)
  } finally {
    if (page.url() !== 'about:blank') await page.goto('about:blank')
    const failures: string[] = []
    for (const [path, method] of [...cleanup].reverse()) {
      const response = await request.fetch(path, { method, headers })
      if (!response.ok()) failures.push(`${method} ${path}: ${await response.text()}`)
    }
    const logout = await request.post('/v1/session/logout', { headers })
    expect(logout.ok()).toBe(true)
    expect(failures, 'test data cleanup').toEqual([])
  }
})
