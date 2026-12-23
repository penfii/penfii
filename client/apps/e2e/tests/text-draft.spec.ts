import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Browser, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-253: two people edit one document template and one Sprint goal. The first save stays on the server, the second
// is refused, keeps what was typed on screen and applies it on the latest only when asked.

const headers = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers, data })
  const text = await response.text()
  expect(response.status(), `${method} ${path}: ${text}`).toBeLessThan(300)
  return (text ? JSON.parse(text) : undefined) as T
}

/** A second person, an admin of the Workspace, signed in in a context of their own. */
async function colleague(browser: Browser, email: string, watchPage: (page: Page) => void): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  watchPage(page)
  await logIn(page, email)
  return page
}

test('a document template saved by two people keeps the first save and the second person\'s text', async ({ page, browser, request, watchPage, allowProblem }) => {
  // The second save is refused on purpose.
  allowProblem(/409/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const root = `/v1/workspaces/${workspaceId}/doc-templates`
  const tag = `e2e-textdraft-${randomUUID().slice(0, 8)}`
  const source = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `${tag} source`, visibility: 'WORKSPACE', contentMd: 'Agenda' })
  const template = await call<{ id: string }>(request, 'POST', root, { name: tag, fromDocId: source.id })
  const other = await owner.newPerson(workspaceId, 'textdraft', 'ADMIN')
  await logIn(page, accountA.email)
  const second = await colleague(browser, other.email, watchPage)
  try {
    const open = async (target: Page) => {
      await target.goto(`/w/${workspaceId}/docs`)
      await target.getByRole('button', { name: 'Manage templates' }).click()
      await target.getByRole('dialog', { name: 'Templates' }).getByRole('button', { name: `Edit “${tag}”` }).click()
      const text = target.getByRole('textbox', { name: 'Template content' })
      await expect(text).toHaveValue('Agenda')
      return text
    }
    const first = await open(page)
    const mine = await open(second)
    await first.fill('First person')
    await mine.fill('Second person')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByRole('dialog', { name: 'Templates' }).getByRole('status')).toHaveText('Template saved.')

    await second.getByRole('button', { name: 'Save changes' }).click()
    await expect(second.getByRole('alert').filter({ hasText: 'Someone else saved first' })).toBeVisible()
    await expect(mine).toHaveValue('Second person')
    expect((await call<{ contentMd: string }>(request, 'GET', `${root}/${template.id}`)).contentMd).toBe('First person')

    await second.getByRole('button', { name: 'Apply my changes to the latest' }).click()
    // Both changed the same line, so both are shown, marked, and nothing can be saved until they are sorted out.
    await expect(mine).toHaveValue(/First person[\s\S]*Second person|Second person[\s\S]*First person/)
    await expect(second.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    await mine.fill('Both people')
    await second.getByRole('button', { name: 'Save changes' }).click()
    await expect(second.getByRole('dialog', { name: 'Templates' }).getByRole('status')).toHaveText('Template saved.')
    expect((await call<{ contentMd: string }>(request, 'GET', `${root}/${template.id}`)).contentMd).toBe('Both people')
  } finally {
    await second.context().close()
    await call(request, 'DELETE', `${root}/${template.id}`)
    await call(request, 'DELETE', `/v1/docs/${source.id}`)
  }
})

test('a Sprint goal saved by two people keeps the first save and the second person\'s text', async ({ page, browser, request, watchPage, allowProblem }) => {
  allowProblem(/409/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA text draft ${randomUUID().slice(0, 4)}`)
  await owner.createSprint(project.id, 'Sprint', '2027-03-01', '2027-03-14')
  const other = await owner.newPerson(workspaceId, 'textdraft')
  await logIn(page, accountA.email)
  const second = await colleague(browser, other.email, watchPage)
  // Only a participant of the Project opens its planning, whatever their role in the Workspace.
  const otherId = (await call<{ id: string }>(second.request, 'GET', '/v1/me')).id
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${otherId}`, { role: 'ADMIN' })
  const goal = async () => (await call<{ sprints: Array<{ goal: string | null }> }>(request, 'GET', `/v1/projects/${project.id}/planning`)).sprints[0]!.goal
  try {
    const open = async (target: Page) => {
      await target.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
      await target.getByRole('button', { name: 'Edit goal', exact: true }).click()
      const text = target.locator('.short-markdown-field textarea.md-textarea')
      await expect(text).toBeVisible()
      return text
    }
    const first = await open(page)
    const mine = await open(second)
    await first.fill('First person')
    await mine.fill('Second person')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(goal).toBe('First person')

    await second.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(second.getByRole('alert').filter({ hasText: 'Someone else saved first' })).toBeVisible()
    await expect(mine).toHaveValue('Second person')
    expect(await goal()).toBe('First person')

    await second.getByRole('button', { name: 'Discard mine and show the latest' }).click()
    await expect(mine).toHaveValue('First person')
  } finally {
    await second.context().close()
  }
})
