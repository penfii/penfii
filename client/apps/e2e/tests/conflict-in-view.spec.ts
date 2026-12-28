import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-4 P-1: in a description longer than the screen, a save refused because it was saved elsewhere must say so where the
// person is, not only above the text while Save turns grey.

test.use({ viewport: { width: 1280, height: 900 } })

test('a refused description save brings its reason into view and keeps the text', async ({ page, request, allowProblem }) => {
  // The save over the newer revision is refused on purpose.
  allowProblem(/^409 PATCH \S+\/v1\/tickets\//)
  allowProblem(/status of 409/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA long ${randomUUID().slice(0, 5)}`)
  const long = Array.from({ length: 120 }, (_, index) => `line ${String(index + 1)}`).join('\n\n')
  const write = async (method: string, path: string, data: unknown) => {
    const response = await request.fetch(path, { method, headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
    expect(response.ok(), await response.text()).toBe(true)
    return (await response.json()) as { id: string; revisionNo: number }
  }
  const ticket = await write('POST', `/v1/projects/${project.id}/tickets`, { title: 'Long description', descriptionMd: long })

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await page.getByRole('button', { name: 'Edit description' }).click()
  const box = page.locator('.ticket-panel .md-textarea').first()
  await expect(box).toHaveValue(/line 120/)
  await box.fill(`${long}\n\nmine`)
  await write('PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: ticket.revisionNo, descriptionMd: 'theirs' })
  const save = page.locator('.ticket-panel').getByRole('button', { name: 'Save', exact: true })
  await save.scrollIntoViewIfNeeded()
  await save.click()

  const reason = page.locator('.md-stale')
  await expect(reason).toBeInViewport({ ratio: 1 })
  await expect(reason).toBeFocused()
  await expect(box).toHaveValue(`${long}\n\nmine`)
})
