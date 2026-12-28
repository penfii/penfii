import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, signedInContext, call } from '../support/api'

// Step 21 (F2 of the MU-1 cross-check): a field the person is typing into saves against what they saw when they began. When
// someone else changes the same field meanwhile, the save gives the conflict view (their value and mine), never a silent
// replacement. Two people, the order controlled: B types, A saves, B commits.

async function idOf(email: string): Promise<string> {
  const context = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080' })
  try {
    return (await (await apiAs(context, email)).me()).id
  } finally {
    await context.dispose()
  }
}

type Ticket = { id: string; key: string; title: string; revisionNo: number; estimate?: { value: string } | null }

test('a title or an estimate typed over the same field changed elsewhere gives the conflict view and replaces nothing', async ({ browser, request, watchPage, allowProblem }) => {
  // The refusals this test provokes: the server's 409 for a save over a newer revision, and the browser's note of it.
  allowProblem(/^409 PATCH \S+\/v1\/tickets\//)
  allowProblem(/status of 409/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const writer = await owner.newPerson(workspaceId, 'edit-conflict')
  const writerId = await idOf(writer.email)
  const project = await owner.createProject(workspaceId, `e2e edit conflict ${randomUUID().slice(0, 5)}`)
  await call(request, 'PATCH', `/v1/projects/${project.id}`, { estimateUnit: 'POINTS' })
  await call(request, 'PUT', `/v1/projects/${project.id}/grants/${writerId}`, { role: 'EDITOR' })
  const ticket = await call<Ticket>(request, 'POST', `/v1/projects/${project.id}/tickets`, { title: 'Title two', descriptionMd: 'd' })

  const { page } = await signedInContext(browser, writer.email, watchPage)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  // Every save this person's screen sends: one Enter is one save, also when the refusal's banner takes the focus after it.
  const saves: string[] = []
  page.on('request', (sent) => {
    if (sent.method() === 'PATCH' && sent.url().endsWith(`/v1/tickets/${ticket.id}`)) saves.push(sent.postData() ?? '')
  })
  const title = page.getByRole('textbox', { name: 'Title' })
  const estimate = page.getByRole('textbox', { name: 'Estimate' })
  await expect(title).toHaveValue('Title two')
  const conflict = page.getByRole('alert', { name: 'Someone else changed this ticket first' })
  const current = async () => call<Ticket>(request, 'GET', `/v1/tickets/${ticket.id}`)

  // The title: B types, A renames (B's panel shows it), B commits.
  await title.click()
  await title.press('End')
  await title.pressSequentially(' EDITED')
  const renamed = await call<Ticket>(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: (await current()).revisionNo, title: 'Title three' })
  await expect(page.getByRole('heading', { name: /Title three/ })).toBeVisible()
  await expect(title).toHaveValue('Title two EDITED')
  await expect(page.getByText(/Changed elsewhere to “Title three”/)).toBeVisible()
  await title.press('Enter')
  await expect(conflict).toBeVisible()
  expect((await current()).title, 'the rename made meanwhile is not replaced').toBe('Title three')
  expect(renamed.title).toBe('Title three')
  // What B typed is still in the field and the conflict names both.
  await expect(title).toHaveValue('Title two EDITED')
  await expect(conflict).toContainText('Title three')
  // Reapplying on the latest is the person's own choice: only then is the other title replaced.
  await conflict.getByRole('button', { name: 'Re-apply on latest' }).click()
  await expect(conflict).toHaveCount(0)
  await expect.poll(async () => (await current()).title).toBe('Title two EDITED')

  // The estimate: the same order.
  await page.getByRole('button', { name: 'More properties' }).click()
  await estimate.click()
  await estimate.fill('8')
  await call(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: (await current()).revisionNo, estimate: { value: '5' } })
  await expect.poll(async () => (await current()).estimate?.value).toBe('5')
  await expect(page.getByText(/Changed elsewhere|changed elsewhere/).first()).toBeVisible()
  await expect(estimate).toHaveValue('8')
  await estimate.press('Enter')
  await expect(conflict).toBeVisible()
  expect((await current()).estimate?.value, 'the estimate set meanwhile is not replaced').toBe('5')
  await expect(conflict).toContainText('5')
  await expect(conflict).toContainText('8')
  // The field was disabled while the save was on its way, and so lost the focus: what that sends has been sent by now.
  await expect(estimate).toBeEnabled()
  await page.waitForLoadState('networkidle')
  // The title refused, the title applied again, and the estimate refused.
  expect(saves, saves.join('\n')).toHaveLength(3)
})
