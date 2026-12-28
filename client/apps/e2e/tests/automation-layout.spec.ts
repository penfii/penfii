import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/** The lead's automation pass (S4): two layout faults, measured in the browser. */

test('the Workflow card in Project settings has one button, to the workflow editor (PFI-126)', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-wf-card ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
  const links = page.locator('.workflow-card-links > a')
  await expect(links).toHaveCount(1)
  await expect(links.first()).toHaveAttribute('href', `/w/${workspaceId}/projects/${project.id}/workflow`)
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

test('the sample change box keeps its words off its border, and Validate shows what it found (UI-2)', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const projectName = `e2e-auto-ui2 ${randomUUID().slice(0, 6)}`
  await api.createProject(workspaceId, projectName)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/automation`)
  await page.getByRole('button', { name: 'New rule' }).click()
  const dialog = page.getByRole('dialog', { name: 'New rule' })
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(`e2e-auto-ui2 ${randomUUID().slice(0, 6)}`)
  await dialog.getByRole('combobox', { name: /^Project/ }).selectOption({ label: projectName })
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(page).toHaveURL(/\/automation\/[0-9a-f-]{36}$/)
  const ruleId = page.url().split('/').pop()!
  try {
    await page.getByRole('tab', { name: 'Preview' }).click()
    const box = page.locator('fieldset.automation-options').first()
    const place = await box.evaluate((element) => {
      const hint = element.querySelector('p')!.getBoundingClientRect()
      return { inset: hint.left - element.getBoundingClientRect().left, hintBottom: hint.bottom, fieldTop: element.querySelector('label')!.getBoundingClientRect().top }
    })
    expect.soft(place.inset, 'room between the border and the words').toBeGreaterThanOrEqual(8)
    expect.soft(place.hintBottom, 'the hint has its own line above the field').toBeLessThanOrEqual(place.fieldTop)
    // A select sized by its own text comes out a few pixels short of it: there is room to spare beside the longest one.
    const spare = await box.locator('select').first().evaluate((select: HTMLSelectElement) => {
      // The Korean sentence is the longer one, and the one that was cut.
      select.options[0]!.text = '지정하지 않음 (현재 값 사용)'
      const style = getComputedStyle(select)
      const pen = document.createElement('canvas').getContext('2d')!
      pen.font = style.font
      return select.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - pen.measureText(select.options[0]!.text).width
    })
    expect.soft(spare, 'room beside the longest choice').toBeGreaterThanOrEqual(8)
    // A new rule has nothing to run: pressed from another tab, the finding is shown, not only a dot on a tab.
    await page.getByRole('button', { name: 'Validate' }).click()
    await expect(page.locator('.automation-problems').first()).toBeVisible()
  } finally {
    await request.fetch(`/v1/automation/rules/${ruleId}`, { method: 'DELETE', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() } })
  }
})

test('who a rule runs as is read on one line (UI-2)', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const projectName = `e2e-auto-facts ${randomUUID().slice(0, 6)}`
  await api.createProject(workspaceId, projectName)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/automation`)
  await page.getByRole('button', { name: 'New rule' }).click()
  const dialog = page.getByRole('dialog', { name: 'New rule' })
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(`e2e-auto-facts ${randomUUID().slice(0, 6)}`)
  await dialog.getByRole('combobox', { name: /^Project/ }).selectOption({ label: projectName })
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(page).toHaveURL(/\/automation\/[0-9a-f-]{36}$/)
  const ruleId = page.url().split('/').pop()!
  try {
    const actor = page.locator('.automation-facts dd').first()
    await expect(actor).toHaveText('Penfii Automation')
    // The browser's own 40px indent of a definition takes that room from the value: it wraps beside short names.
    expect(await actor.evaluate((element) => getComputedStyle(element).marginInlineStart), 'indent of the value').toBe('0px')
  } finally {
    await request.fetch(`/v1/automation/rules/${ruleId}`, { method: 'DELETE', headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() } })
  }
})
