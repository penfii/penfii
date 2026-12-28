import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-239: the Team settings form an administrator has open while somebody else saves the same Team.

const HEADERS = { 'x-penfii-client': '1' }

test('a Team form keeps the other person\'s change, and keeps what was typed when both changed one field', async ({ page, request, allowProblem }) => {
  // The refusal this test is about.
  allowProblem(/409 PATCH .*\/teams\/|status of 409 \(Conflict\)/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const me = await owner.me()
  const name = `QA conflict ${randomUUID().slice(0, 6)}`
  const headers = () => ({ ...HEADERS, 'idempotency-key': randomUUID() })
  const made = await request.post(`/v1/workspaces/${workspaceId}/teams`, { headers: headers(), data: { name, members: [{ userId: me.id, role: 'MANAGER' }] } })
  expect(made.ok(), await made.text()).toBe(true)
  const team = (await made.json() as { id: string }).id
  const path = `/v1/workspaces/${workspaceId}/teams/${team}`
  /** The other administrator's save. */
  const theirs = async (description: string) => {
    const saved = await request.patch(path, { headers: headers(), data: { description } })
    expect(saved.ok(), await saved.text()).toBe(true)
  }
  const stored = async () => {
    const space = await (await request.get(`/v1/workspaces/${workspaceId}/space`, { headers: HEADERS })).json() as { teams: { id: string; name: string; description: string | null }[] }
    const found = space.teams.find((item) => item.id === team)!
    return { name: found.name, description: found.description }
  }

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/directory/teams/${team}`)
  const form = page.locator('.team-info-form')
  const description = form.locator('.short-markdown-field textarea.md-textarea')
  await expect(description).toBeVisible()

  // Renamed here after the description was saved there: both stay.
  await theirs('written there')
  await form.getByRole('textbox').first().fill(`${name} renamed`)
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(form.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
  expect(await stored()).toEqual({ name: `${name} renamed`, description: 'written there' })

  // Both change the description.
  await expect(description).toHaveValue('written there')
  await description.fill('written here')
  await theirs('written there again')
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  const note = form.locator('.field-conflict')
  await expect(note).toContainText('written here')
  await expect(note).toContainText('written there again')
  await expect(description).toHaveValue('written here')
  await expect(form.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  expect((await stored()).description).toBe('written there again')
  await note.getByRole('button', { name: 'Keep my input' }).click()
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(form.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
  expect((await stored()).description).toBe('written here')
})
