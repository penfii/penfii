import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { Api, apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

test('Esc cancels a changed ticket description without closing its panel', async ({ page }) => {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspace = await api.workspaceId()
  const project = await api.createProject(workspace, `e2e-pfi049-${randomUUID().slice(0, 6)}`)
  const original = `Original description ${randomUUID().slice(0, 6)}`
  const ticket = await api.createTicket(project.id, 'Description Escape', original)
  const route = `/w/${workspace}/projects/${project.id}/work?panel=ticket:${ticket.id}`
  await page.goto(route)
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })

  await panel.getByRole('button', { name: 'Edit description' }).click()
  const editor = panel.getByRole('textbox', { name: 'Description' })
  await editor.fill(`${original} changed`)
  await editor.press('Escape')
  const confirm = page.getByRole('dialog', { name: 'Leave the description?' })
  await expect(confirm).toBeVisible()
  await expect(panel).toBeVisible()
  await expect(confirm.getByRole('button', { name: 'Keep editing' })).toBeFocused()
  await confirm.getByRole('button', { name: 'Keep editing' }).click()
  await expect(confirm).toHaveCount(0)
  await expect(editor).toHaveValue(`${original} changed`)

  await editor.focus()
  await editor.press('Escape')
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Discard' }).click()
  await expect(editor).toHaveCount(0)
  await expect(panel).toContainText(original)
  await expect(page).toHaveURL(route)

  await panel.getByRole('button', { name: 'Edit description' }).click()
  await panel.getByRole('textbox', { name: 'Description' }).fill(`${original} saved`)
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(panel.getByRole('textbox', { name: 'Description' })).toHaveCount(0)
  await expect(panel).toContainText(`${original} saved`)
  await expect(page).toHaveURL(route)

  await panel.getByRole('button', { name: 'Edit description' }).click()
  await panel.getByRole('button', { name: 'Cancel edit', exact: true }).click()
  await expect(panel.getByRole('textbox', { name: 'Description' })).toHaveCount(0)
  await expect(panel).toContainText(`${original} saved`)
  await expect(page).toHaveURL(route)
})

test('browser Back asks before leaving a changed ticket description and keeps the panel address while editing', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const project = await api.createProject(workspace, `e2e-pfi049-back-${randomUUID().slice(0, 6)}`)
  const original = `Original description ${randomUUID().slice(0, 6)}`
  const ticket = await api.createTicket(project.id, 'Description Back', original)

  await logIn(page, accountA.email)
  const boardUrl = `/w/${workspace}/projects/${project.id}/work`
  await page.goto(boardUrl)
  await page.getByRole('button', { name: `Open ${ticket.key}` }).click()
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })
  const route = new RegExp(`panel=ticket(?::|%3A)${ticket.id}`)
  await expect(page).toHaveURL(route)

  await panel.getByRole('button', { name: 'Edit description' }).click()
  const editor = panel.getByRole('textbox', { name: 'Description' })
  const draft = `${original} changed before Back`
  await editor.fill(draft)
  await page.goBack()

  // PFI-049 documents that browser Back returns to the board but must not silently discard typed text.
  const confirm = page.getByRole('dialog', { name: 'Leave the description?' })
  await expect(confirm).toBeVisible()
  await expect(page).toHaveURL(route)
  await expect(panel).toBeVisible()
  await expect(editor).toHaveValue(draft)
  await confirm.getByRole('button', { name: 'Keep editing' }).click()
  // The question closes on the render after the answer; until then it is modal and the editor behind it is inert.
  await expect(confirm).toHaveCount(0)
  await expect(page).toHaveURL(route)
  await expect(editor).toHaveValue(draft)

  await editor.fill(original)
  await page.goBack()
  await expect(page).toHaveURL(boardUrl)
  await expect(panel).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Leave the description?' })).toHaveCount(0)
})
