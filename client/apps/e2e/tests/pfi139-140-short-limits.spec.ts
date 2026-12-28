import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-139 / PFI-140: a short input says how long its text is against the server's limit and never cuts what is typed or
 * pasted. Over the limit the text stays, the count line says how many to take out, and the save is refused without a request.
 * The limits are checked here against the API itself (the last accepted length and the first refused one), so a limit that
 * is changed in only one place fails here. Text is put in with `keyboard.insertText`, which is what a paste does to an input.
 */
const HEADERS = { 'x-penfii-client': '1' }

async function raw(request: APIRequestContext, method: string, path: string, data: unknown) {
  return request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
}

const paste = async (page: Page, text: string) => page.keyboard.insertText(text)

test('Ticket title: 300 characters are accepted by the API and the page, 301 are kept, counted and refused with the API\'s sentence', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-limit ${tag}`)

  // The API: the last accepted length and the first refused one, and the sentence it says.
  const ok = await raw(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: 'a'.repeat(300) })
  expect(ok.status(), await ok.text()).toBe(201)
  const refused = await raw(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: 'a'.repeat(301) })
  expect(refused.status()).toBe(400)
  expect(((await refused.json()) as { message: string }).message).toBe('title must be 1..300 characters')

  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`)
  const form = page.getByRole('complementary', { name: 'Create ticket' })
  const title = form.getByLabel('Title *')
  const created: string[] = []
  page.on('request', (made) => { if (made.method() === 'POST' && new URL(made.url()).pathname === `/v1/projects/${project.id}/tickets`) created.push(made.url()) })

  // 301 pasted: all of it is kept, the count says one over, and Create sends nothing and takes the focus to the title.
  await title.focus()
  await paste(page, 'b'.repeat(301))
  await expect(title).toHaveValue('b'.repeat(301))
  await expect(title).toHaveAttribute('aria-invalid', 'true')
  await expect(form.locator('.short-count')).toHaveText('301 of 300 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
  await form.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(title).toBeFocused()
  await expect(title).toHaveValue('b'.repeat(301))
  expect(created, 'a title over the limit is not sent').toEqual([])

  // One taken out: exactly the limit. It says how many are left, and the Ticket is made.
  await title.press('Backspace')
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(form.locator('.short-count')).toHaveText('300 of 300 characters · 0 left')
  const made = page.waitForResponse((answer) => answer.request().method() === 'POST' && new URL(answer.url()).pathname === `/v1/projects/${project.id}/tickets`)
  await form.getByRole('button', { name: 'Create', exact: true }).click()
  expect((await made).status()).toBe(201)
})

test('Ticket title: the count is the server\'s (trimmed, one per Unicode scalar), so spaces around the text and an emoji count as the API counts them', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-limit-scalar ${randomUUID().slice(0, 6)}`)
  // 300 emoji are 300 scalars (and 600 UTF-16 units): the API accepts them; 301 are refused.
  const emoji = (n: number) => '😀'.repeat(n)
  const ok = await raw(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: `  ${emoji(300)}  ` })
  expect(ok.status(), await ok.text()).toBe(201)
  expect((await raw(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: emoji(301) })).status()).toBe(400)

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`)
  const form = page.getByRole('complementary', { name: 'Create ticket' })
  const title = form.getByLabel('Title *')
  await title.focus()
  await paste(page, `  ${emoji(300)}  `)
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(form.locator('.short-count')).toHaveText('300 of 300 characters · 0 left')
  await title.fill(emoji(301))
  await expect(form.locator('.short-count')).toHaveText('301 of 300 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
})

test('Automation description: 2,000 characters are accepted by the API and the page; over that the text stays, the count says so, and a refusal by the server is said under the field', async ({ page, request, allowProblem }) => {
  allowProblem(/400 PATCH .*\/v1\/automation\/rules\//) // the server's refusal is made up here on purpose
  allowProblem(/status of 400/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `e2e-limit-rule ${tag}`)
  const definition = {
    schema: 1,
    trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' },
    branchMode: 'IF_ELSE',
    branches: [{ name: '', actions: [{ kind: 'comment', params: { text: 'Moved', format: 'markdown' } }] }],
    scope: { projectIds: [project.id], channelIds: [], disclosureChannelIds: [] },
    settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
  }
  const body = (description: string) => ({ workspaceId, scopeKind: 'PROJECT', projectId: project.id, name: `e2e limit rule ${tag}`, description, definition })
  const made = await raw(request, 'POST', '/v1/automation/rules', body('d'.repeat(2000)))
  expect(made.status(), await made.text()).toBe(201)
  const rule = (await made.json()) as { id: string }
  const refused = await raw(request, 'POST', '/v1/automation/rules', body('d'.repeat(2001)))
  expect(refused.status()).toBe(400)
  const sentence = ((await refused.json()) as { message: string }).message
  expect(sentence).toBe('description must be at most 2000 characters')

  await logIn(page, accountA.email)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/w/${workspaceId}/automation/${rule.id}`)
  const description = page.getByLabel('Description (optional)')
  await expect(description).toHaveValue('d'.repeat(2000))
  const saves: string[] = []
  page.on('request', (sent) => { if (sent.method() === 'PATCH' && new URL(sent.url()).pathname === `/v1/automation/rules/${rule.id}`) saves.push(sent.postData() ?? '') })

  // One more pasted: kept in full, counted, and the save sends nothing.
  await description.focus()
  await description.press('Control+End')
  await paste(page, 'x')
  await expect(description).toHaveValue(`${'d'.repeat(2000)}x`)
  await expect(description).toHaveAttribute('aria-invalid', 'true')
  await expect(page.locator('.short-count').filter({ hasText: '2,001 of 2,000' })).toContainText('1 over the limit')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(description).toBeFocused()
  expect(saves, 'a description over the limit is not sent').toEqual([])

  // The client and the server can drift (an older page, a changed limit): the page lets 2,000 through and the server says no.
  // That sentence is shown under the description, as it is, and the text is kept.
  await description.press('Backspace')
  await expect(description).not.toHaveAttribute('aria-invalid', 'true')
  await page.route(`**/v1/automation/rules/${rule.id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'validation', message: sentence }) })
  })
  // Back at the stored text there is nothing to save; another 2,000th character is a change.
  await expect(page.getByRole('button', { name: 'Save draft' })).toBeDisabled()
  await description.press('Backspace')
  await paste(page, 'e')
  const changed = `${'d'.repeat(1999)}e`
  await page.getByRole('button', { name: 'Save draft' }).click()
  const said = page.locator('.field-error', { hasText: sentence })
  await expect(said).toBeVisible()
  await expect(said).toHaveAttribute('role', 'alert')
  await expect(description).toHaveAttribute('aria-describedby', new RegExp((await said.getAttribute('id')) ?? 'none'))
  await expect(description).toHaveValue(changed)
  await expect(page.getByText('That did not work. Please try again.')).toHaveCount(0)
  // Typing again clears it.
  await description.press('Backspace')
  await expect(said).toHaveCount(0)
})
