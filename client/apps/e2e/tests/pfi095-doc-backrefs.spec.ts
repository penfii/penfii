import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

type Doc = { id: string; title: string; projectId: string | null; parentId: string | null; visibility: string; revisionNo: number }

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const writeHeaders: Record<string, string> = method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}
  const response = await request.fetch(path, { method, headers: { ...headers, ...writeHeaders }, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

const test = watchedTest.extend<{
  docs: {
    request: APIRequestContext
    workspace: string
    home: string
    tag: string
    project: (suffix: string) => Promise<{ id: string; name: string }>
    create: (suffix: string, fields?: Record<string, unknown>) => Promise<Doc>
    remove: (id: string) => Promise<void>
    track: (path: string, method?: 'DELETE' | 'POST') => void
  }
}>({
  docs: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-knowledge-${randomUUID().slice(0, 8)}`
    const cleanup = new Map<string, 'DELETE' | 'POST'>()
    const project = async (suffix: string) => {
      const name = `${tag} ${suffix}`
      return { ...await api.createProject(workspace, name), name }
    }
    const create = async (suffix: string, fields: Record<string, unknown> = {}) => {
      const doc = await call<Doc>(request, 'POST', `/v1/workspaces/${workspace}/docs`, {
        title: `${tag} ${suffix}`, visibility: 'WORKSPACE', ...fields,
      })
      cleanup.set(`/v1/docs/${doc.id}`, 'DELETE')
      return doc
    }
    const remove = async (id: string) => {
      const path = `/v1/docs/${id}`
      await call(request, 'DELETE', path)
      cleanup.delete(path)
    }
    try {
      await provide({ request, workspace, home: `/w/${workspace}/docs`, tag, project, create, remove, track: (path, method = 'DELETE') => { cleanup.set(path, method) } })
    } finally {
      // The API has no Project deletion. Only uniquely named test Projects may remain.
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
  },
})


const reference = (id: string) => `see [doc](penfii:doc/${id})`

test('the info panel lists the Docs and Tickets that name a page: Docs open, Tickets folded, three then View all', async ({ page, docs }) => {
  const { request, workspace } = docs
  const project = await docs.project('refs')
  const target = await docs.create('target', { projectId: project.id })
  const sources: Doc[] = []
  for (const n of [1, 2, 3, 4]) sources.push(await docs.create(`source ${n}`, { contentMd: reference(target.id) }))
  const ticket = await call<{ key: string }>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `${docs.tag} ticket`, descriptionMd: reference(target.id) })
  const lonely = await docs.create('target without references')

  // Counts come from the server: the four Docs and the one Ticket.
  const listed = await call<{ count: number }>(request, 'GET', `/v1/docs/${target.id}/references?kind=DOC`)
  expect(listed.count).toBe(4)

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${docs.home}?doc=${target.id}`)
  const panel = page.locator('.doc-aside')
  const section = panel.getByRole('region', { name: 'Referenced by' })
  const docGroup = section.locator('[data-group="DOC"]')
  await expect(docGroup.getByRole('button', { name: /Docs/ })).toHaveAttribute('aria-expanded', 'true')
  await expect(docGroup.getByRole('listitem')).toHaveCount(3)
  const ticketGroup = section.locator('[data-group="TICKET"]')
  await expect(ticketGroup.getByRole('button', { name: /Tickets/ })).toHaveAttribute('aria-expanded', 'false')
  await expect(ticketGroup.getByRole('listitem')).toHaveCount(0)

  await docGroup.getByRole('button', { name: 'View all' }).click()
  await expect(docGroup.getByRole('listitem')).toHaveCount(4)
  await ticketGroup.getByRole('button', { name: /Tickets/ }).click()
  await expect(ticketGroup.getByRole('link', { name: new RegExp(`${ticket.key}.*${docs.tag} ticket`) })).toBeVisible()

  // A source opens, and a page nothing points at has no section at all.
  await docGroup.getByRole('link', { name: sources[0].title }).click()
  await expect(page).toHaveURL(new RegExp(`doc=${sources[0].id}`))
  await page.goto(`${docs.home}?doc=${lonely.id}`)
  await expect(page.getByRole('heading', { name: lonely.title })).toBeVisible()
  await expect(page.locator('.doc-aside').getByRole('region', { name: 'Referenced by' })).toHaveCount(0)

  // Removing the last reference of a source removes the entry.
  await docs.remove(sources[3].id)
  await expect.poll(async () => (await call<{ count: number }>(request, 'GET', `/v1/docs/${target.id}/references?kind=DOC`)).count).toBe(3)
  void workspace
})

test('on a narrow screen the same groups are in the info sheet', async ({ page, docs }) => {
  const target = await docs.create('sheet target')
  const source = await docs.create('sheet source', { contentMd: reference(target.id) })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${docs.home}?doc=${target.id}`)
  await page.getByRole('button', { name: /info/i }).first().click()
  const sheet = page.getByRole('dialog')
  await expect(sheet.locator('[data-group="DOC"]').getByRole('link', { name: source.title })).toBeVisible()
})
