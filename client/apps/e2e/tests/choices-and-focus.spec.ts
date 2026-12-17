import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// X2-14 / X2-15 / X2-16 (PR-M2), through the real screens in every engine.

test('the Move dialog starts on "Choose": no Project is picked for the person and Move stays off', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const source = await api.createProject(workspace, `e2e-move-from-${tag}`)
  await api.createProject(workspace, `e2e-move-to-${tag}`)
  const ticket = await api.createTicket(source.id, `e2e move ${tag}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${source.id}/work?panel=ticket:${ticket.id}`)
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Move to project' }).click()
  const dialog = page.getByRole('dialog').last()
  const target = dialog.getByLabel('Target project')
  await expect(target).toHaveValue('')
  await expect(dialog.getByRole('button', { name: 'Move', exact: true })).toBeDisabled()
  // Tab and Enter from the field lands on "Cancel" (Move is off) and moves nothing: the ticket keeps its key and revision.
  await target.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  expect((await api.ticket(ticket.id)).revisionNo).toBe(ticket.revisionNo)
  await expect(page).toHaveURL(new RegExp(`/projects/${source.id}/`))
})

test('a new automation rule opens with the focus in its name, and Save draft keeps the focus', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  // The rule, its name and its Project are this test's: the rule list of the Workspace holds what other specs made, and a name
  // another run chose is not looked for (the dialog's Project picker lists those specs' Projects too, one named "…rename…").
  const tag = randomUUID().slice(0, 6)
  const projectName = `e2e-rule-${tag}`
  await api.createProject(workspace, projectName)
  const ruleName = `e2e rule ${tag}`
  await logIn(page, accountA.email)
  let ruleId = ''
  try {
    await page.goto(`/w/${workspace}/automation`)
    await page.getByRole('button', { name: 'New rule' }).click()
    // getByLabel matches any case-insensitive part of a name, so the field is named by role and the start of its own name.
    const dialog = page.getByRole('dialog', { name: 'New rule' })
    await dialog.getByRole('textbox', { name: /^Name\b/ }).fill(ruleName)
    await dialog.getByRole('combobox', { name: /^Project/ }).selectOption({ label: projectName })
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page).toHaveURL(/\/automation\/[0-9a-f-]{36}$/)
    ruleId = page.url().split('/').pop()!
    const name = page.locator('.automation-meta').getByRole('textbox', { name: /^Name\b/ })
    await expect(name).toBeFocused()
    await name.fill(`${ruleName} renamed`)
    const save = page.getByRole('button', { name: 'Save draft' })
    await save.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible()
    await expect(save).toBeFocused()
  } finally {
    // The API has no Project deletion, so only the uniquely named Project stays; the rule goes.
    if (ruleId) {
      const deleted = await request.delete(`/v1/automation/rules/${ruleId}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() } })
      expect(deleted.ok(), await deleted.text()).toBe(true)
    }
  }
})

test('the time of a message reads 오전/오후 in Korean in every engine, as the lists do', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const channel = await api.createChannel(workspace, `e2e-time-${randomUUID().slice(0, 6)}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: 'e2e time form' },
  })
  expect(sent.ok()).toBe(true)
  await logIn(page, accountA.email)
  await page.evaluate(() => localStorage.setItem('penfii.locale', 'ko-KR'))
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const time = page.locator('.message time').first()
  await expect(time).toHaveText(/^(오전|오후) \d{1,2}:\d{2}$/)
})
