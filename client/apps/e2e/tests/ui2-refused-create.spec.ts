// UI-2-A-3: what the first save of a new page does after a refusal and after a lost answer.
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

const created = /\/v1\/workspaces\/[^/]+\/docs$/

async function startDraft(page: Page, title: string) {
  await page.getByRole('button', { name: 'New document' }).first().click()
  await page.getByRole('textbox', { name: 'Title (required)' }).fill(title)
}
async function save(page: Page) {
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Save and create' }).click()
}
async function rename(page: Page, title: string) {
  await page.getByRole('button', { name: 'Keep writing' }).click()
  await page.getByRole('textbox', { name: 'Title (required)' }).fill(title)
}

test('a lost answer and then a changed title make one page, with what was written last', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs`)
  await startDraft(page, `e2e-lost-${tag}`)
  // The server makes the page; its answer never arrives.
  await page.route(created, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await route.fetch()
    await route.abort()
  }, { times: 1 })
  allowProblem(/\/docs|ERR_FAILED/)
  await save(page)
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible()
  await rename(page, `e2e-after-${tag}`)
  await save(page)
  await expect(page.getByRole('textbox', { name: 'Document title' })).toHaveValue(`e2e-after-${tag}`)
  await expect(page.getByRole('link', { name: `e2e-lost-${tag}` })).toHaveCount(0)
})

for (const [status, what] of [[403, 'a refusal for rights'], [500, 'a server that could not store it']] as const) {
  test(`after ${what}, the next save makes one page with what is written then`, async ({ page, request, allowProblem }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const tag = randomUUID().slice(0, 6)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs`)
    await startDraft(page, `e2e-no-${status}-${tag}`)
    await page.route(created, (route) => route.request().method() === 'POST'
      ? route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: 'error', message: 'no' }) })
      : route.fallback(), { times: 1 })
    allowProblem(new RegExp(`${status}`))
    await save(page)
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible()
    await rename(page, `e2e-yes-${status}-${tag}`)
    await save(page)
    await expect(page.getByRole('textbox', { name: 'Document title' })).toHaveValue(`e2e-yes-${status}-${tag}`)
    await expect(page.getByRole('link', { name: `e2e-no-${status}-${tag}` })).toHaveCount(0)
  })
}

test('under a page that went to the trash, a later save asks for what is written now', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const parent = await api.createDoc(workspaceId, `e2e-parent-${tag}`)
  // To the trash through the API, with the headers the web app sends.
  const trash = () => request.delete(`/v1/docs/${parent.id}?expectedRevisionNo=${parent.revisionNo}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() } })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${parent.id}`)
  await page.locator('.doc-topbar').getByRole('button', { name: 'More actions' }).click()
  await page.locator('button:visible', { hasText: 'Add subpage' }).last().click()
  await page.getByRole('textbox', { name: 'Title (required)' }).fill(`e2e-first-${tag}`)
  expect((await trash()).ok()).toBe(true)
  allowProblem(/422|404|409/)
  const sent: string[] = []
  page.on('request', (made) => { if (made.method() === 'POST' && created.test(made.url())) sent.push((made.postDataJSON() as { title: string }).title) })
  await save(page)
  const alert = page.getByRole('dialog').getByRole('alert')
  await expect(alert).toContainText('restore it, then save again')
  // UI-2-A-5: in line with the dialog's notes.
  expect((await alert.boundingBox())!.x).toBe((await page.getByRole('dialog').locator('.dialog-body > p.hint').boundingBox())!.x)
  await rename(page, `e2e-second-${tag}`)
  await save(page)
  await expect.poll(() => sent).toEqual([`e2e-first-${tag}`, `e2e-second-${tag}`])
})
