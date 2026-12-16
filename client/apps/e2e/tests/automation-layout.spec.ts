import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/** The lead's automation pass (S4): two layout faults, measured in the browser. */

test('the Workflow card in Project settings keeps a gap between its two buttons', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-wf-card ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
  const links = page.locator('.workflow-card-links > a')
  await expect(links).toHaveCount(2)
  const [a, b] = [(await links.nth(0).boundingBox())!, (await links.nth(1).boundingBox())!]
  // Side by side or one under the other: either way at least 8px apart.
  const apart = Math.max(b.x - (a.x + a.width), b.y - (a.y + a.height), a.x - (b.x + b.width), a.y - (b.y + b.height))
  expect(apart, JSON.stringify({ a, b })).toBeGreaterThanOrEqual(8)
})

test("a condition's fields line up, and the variable choice comes after the value, not stacked on it", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const projectName = `e2e-auto-layout ${randomUUID().slice(0, 6)}`
  await api.createProject(workspaceId, projectName)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/automation`)
  await page.getByRole('button', { name: 'New rule' }).click()
  const dialog = page.getByRole('dialog', { name: 'New rule' })
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(`e2e-auto-layout ${randomUUID().slice(0, 6)}`)
  await dialog.getByRole('combobox', { name: /^Project/ }).selectOption({ label: projectName })
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(page).toHaveURL(/\/automation\/[0-9a-f-]{36}$/)
  const ruleId = page.url().split('/').pop()!
  try {
    await page.getByRole('combobox', { name: /^Event/ }).selectOption({ label: 'status changes' })
    await page.getByRole('tab', { name: 'If' }).click()
    await page.locator('.automation-branch').first().getByRole('button', { name: 'Add a condition', exact: true }).click()
    const leaf = page.locator('.automation-leaf').first()
    const control = (name: string) => leaf.getByRole('combobox', { name, exact: true })
    await expect(control('Or a variable')).toBeVisible()
    const tops = await Promise.all(['Target', 'Field', 'Operator', 'Value'].map(async (name) => Math.round((await control(name).boundingBox())!.y)))
    expect(new Set(tops).size, `the four fields share one line: ${tops.join(', ')}`).toBe(1)
    const value = (await control('Value').boundingBox())!
    const variable = (await control('Or a variable').boundingBox())!
    const after = Math.round(variable.y) === Math.round(value.y) && variable.x >= value.x + value.width
    const below = variable.y >= value.y + value.height
    expect(after || below, JSON.stringify({ value, variable })).toBe(true)
  } finally {
    await request.fetch(`/v1/automation/rules/${ruleId}`, { method: 'DELETE', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() } })
  }
})
